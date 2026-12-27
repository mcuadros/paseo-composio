import { hostname } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { withComposio } from "./server/agents";
import { AppCatalog } from "./server/apps";
import { ComposioApi } from "./server/composio-api";
import { CredentialStore, defaultCredentialsPath, type Credentials } from "./server/credentials";
import { BrowserLogin } from "./server/login";
import { OpenedSessions, withComposioOnOpen, within } from "./server/opened";
import { OrgDirectory, orgEntries, orgScope, signedInAccount } from "./server/orgs";
import * as rpc from "./shared/composio";
import type { OrgSettings } from "./shared/orgs";

// Organizations refresh with the apps: on this schedule, as app commands do, and on the app list.
const orgRefreshMs = 10 * 60_000;
const openTimeoutMs = 8_000;

export default function contribute(server: PluginServerContext) {
  const api = new ComposioApi();
  const store = new CredentialStore(defaultCredentialsPath());
  const login = new BrowserLogin(api, store, `Paseo on ${hostname()}`);
  const catalog = new AppCatalog(api);
  const directory = new OrgDirectory(api, store);
  const sessions = new OpenedSessions();
  const settings = server.registerSettings(rpc.agentSettings);

  async function orgSettings(): Promise<OrgSettings> {
    const current = await settings.read();
    return current.status === "ready" ? current.values : { orgs: {}, primaryOrg: null };
  }

  async function status() {
    const credentials = await store.read();
    const connection =
      credentials?.kind === "account"
        ? {
            kind: "account" as const,
            email: credentials.email,
            organization: credentials.organization,
          }
        : credentials
          ? { kind: "consumer_key" as const }
          : null;
    return { connection, ...login.view() };
  }

  async function account() {
    const credentials = await store.read();
    if (credentials?.kind !== "account")
      throw new Error("Sign in with your browser to list your Composio apps.");
    return credentials;
  }

  async function signedOut() {
    if (await store.read()) throw new Error("Sign out of Composio first.");
  }

  server.handle(rpc.status, status);

  server.handle(rpc.startLogin, async () => {
    await signedOut();
    return login.start();
  });

  server.handle(rpc.cancelLogin, async () => {
    login.cancel();
    return status();
  });

  server.handle(rpc.saveKey, async ({ key }) => {
    await signedOut();
    let credentials: Credentials;
    if (key.startsWith("ck_")) {
      await api.verifyConsumerKey(key);
      credentials = { kind: "consumer_key", key };
    } else {
      credentials = await signedInAccount(api, key, "key");
    }
    login.cancel();
    await store.write(credentials);
    return status();
  });

  server.handle(rpc.signOut, async () => {
    const credentials = await store.read();
    // Keys from browser sign-in belong to this host only. A pasted key may serve other clients.
    if (credentials?.kind === "account" && credentials.source === "browser")
      await api.revokeUserKey(credentials.apiKey);
    await store.remove();
    login.cancel();
    return status();
  });

  server.handle(rpc.apps, async () => {
    await directory.refresh();
    const credentials = await account();
    const entries = orgEntries(credentials, await orgSettings());
    const orgs = await Promise.all(
      entries.map(async (org) => {
        const view = { id: org.id, slug: org.slug, name: org.name, default: org.default };
        if (!org.use) return { ...view, apps: [], error: null };
        try {
          return { ...view, apps: await catalog.list(orgScope(credentials, org)), error: null };
        } catch (error) {
          return { ...view, apps: [], error: (error as Error).message };
        }
      }),
    );
    return { orgs };
  });

  server.handle(rpc.tools, async ({ toolkit, org }) => {
    const credentials = await account();
    const entry = orgEntries(credentials, await orgSettings()).find((item) => item.id === org);
    return {
      tools: await api.listTools(entry ? orgScope(credentials, entry) : credentials, toolkit),
    };
  });

  server.handle(rpc.toolkits, async () => {
    const credentials = await store.read();
    // A consumer key cannot list apps; tool rows then fall back to readable slugs.
    if (credentials?.kind !== "account") return { toolkits: [], orgs: [] };
    const used = orgEntries(credentials, await orgSettings()).filter((org) => org.use);
    const lists = await Promise.allSettled(
      used.map((org) => catalog.list(orgScope(credentials, org))),
    );
    // One organization failing leaves only its apps out; all failing keeps the client's commands.
    if (lists.length > 0 && lists.every((list) => list.status === "rejected"))
      throw (lists[0] as PromiseRejectedResult).reason;
    const listed = used.map((org, position) => {
      const list = lists[position]!;
      if (list.status === "fulfilled") return { org, apps: list.value };
      console.error(`Composio apps of ${org.name} not listed:`, (list.reason as Error).message);
      return { org, apps: [] };
    });
    return {
      toolkits: await catalog.catalog(credentials, listed.flatMap(({ apps }) => apps)),
      orgs: listed.map(({ org, apps }) => ({
        slug: org.slug,
        name: org.name,
        primary: org.primary,
        apps: apps.map((app) => app.slug),
      })),
    };
  });

  server.before("agent.create", async ({ request }) => {
    const current = await settings.read();
    if (current.status !== "ready" || !current.values.addToNewAgents) return;
    const credentials = await store.read();
    if (!credentials) return;
    try {
      return await withComposio(request, credentials, api, current.values);
    } catch (error) {
      // Composio being unreachable must not block agent creation.
      console.error("Composio was not added to the new agent:", (error as Error).message);
      return undefined;
    }
  });

  // Agents that existed before the sign-in, or before an organization, get it when they open.
  server.before("agent.session_open", async ({ request }) => {
    try {
      const current = await settings.read();
      if (current.status !== "ready" || !current.values.addToNewAgents) return;
      const credentials = await store.read();
      if (!credentials) return;
      return await within(
        openTimeoutMs,
        withComposioOnOpen(request, credentials, current.values, { api, sessions }),
      );
    } catch (error) {
      // An error here would keep the agent from opening.
      console.error(
        `Composio was not added to agent ${request.agentId}:`,
        (error as Error).message,
      );
      return undefined;
    }
  });

  void directory.refresh();
  const timer = setInterval(() => void directory.refresh(), orgRefreshMs);
  timer.unref?.();

  return () => {
    clearInterval(timer);
    login.cancel();
  };
}
