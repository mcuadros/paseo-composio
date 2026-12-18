import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { mcpServerName, withComposio } from "../server/agents";
import { ComposioApi, type AccountScope } from "../server/composio-api";
import {
  CredentialStore,
  organizations,
  type AccountCredentials,
  type Organization,
} from "../server/credentials";
import { OrgDirectory, orgEntries, signedInAccount } from "../server/orgs";
import { commandPrompt, mentionInstructions, orgCommands } from "../shared/commands";
import { orgSlugs, type OrgSettings } from "../shared/orgs";
import { callOrg, describeCall, parseCall, ToolkitIndex } from "../shared/timeline";

const acme: Organization = {
  id: "ok_acme",
  name: "Acme",
  projectId: "pr_acme",
  consumerUserId: "consumer-acme",
};
const globex: Organization = {
  id: "ok_globex",
  name: "Globex Corp",
  projectId: "pr_globex",
  consumerUserId: "consumer-globex",
};
const initech: Organization = {
  id: "ok_initech",
  name: "Initech",
  projectId: "pr_initech",
  consumerUserId: "consumer-initech",
};

/** An account signed in before organizations: no `orgs` list. */
const singleOrg: AccountCredentials = {
  kind: "account",
  source: "browser",
  apiKey: "uak_secret",
  orgId: acme.id,
  projectId: acme.projectId,
  consumerUserId: acme.consumerUserId,
  email: "ada@example.com",
  organization: acme.name,
};
const twoOrgs: AccountCredentials = { ...singleOrg, orgs: [acme, globex] };
const defaults: OrgSettings = { orgs: {}, primaryOrg: null };

const request = (provider: string, extra: object = {}) => ({
  config: { provider, cwd: "/work", ...extra },
});

function sessionApi(failing: string[] = []) {
  const scopes: AccountScope[] = [];
  return {
    scopes,
    createMcpSession: async (scope: AccountScope) => {
      scopes.push(scope);
      if (failing.includes(scope.orgId)) throw new Error("Composio returned 503");
      return `https://backend.composio.dev/tool_router/${scope.projectId}/mcp`;
    },
  };
}

function quietly<Result>(run: () => Promise<Result>) {
  const errors = mock.method(console, "error", () => {});
  const warnings = mock.method(console, "warn", () => {});
  return run().finally(() => {
    errors.mock.restore();
    warnings.mock.restore();
  });
}

describe("organization discovery", () => {
  test("lists every page of organizations with the user key", async () => {
    const requests: { url: URL; headers: Record<string, string> }[] = [];
    const api = new ComposioApi(async (input, init) => {
      const url = new URL(String(input));
      requests.push({ url, headers: init?.headers as Record<string, string> });
      const second = url.searchParams.get("cursor") === "page-2";
      return Response.json({
        organizations: [
          second
            ? { id: globex.id, name: globex.name, created_at: "", updated_at: "" }
            : { id: acme.id, name: acme.name, created_at: "", updated_at: "" },
        ],
        next_cursor: second ? null : "page-2",
        total_pages: 2,
        current_page: second ? 2 : 1,
        total_items: 2,
      });
    });
    assert.deepEqual(await api.listOrganizations("uak_secret"), [
      { id: acme.id, name: acme.name },
      { id: globex.id, name: globex.name },
    ]);
    assert.deepEqual(
      requests.map(({ url }) => [url.pathname, url.searchParams.get("cursor")]),
      [
        ["/api/v3.1/org/list", null],
        ["/api/v3.1/org/list", "page-2"],
      ],
    );
    assert.equal(requests[0]!.headers["x-user-api-key"], "uak_secret");
    assert.equal(requests[0]!.url.searchParams.get("limit"), "50");
  });

  test("resolves the consumer project of each organization at sign-in", async () => {
    const resolved: string[] = [];
    const account = await signedInAccount(
      {
        resolveAccount: async (apiKey) => ({
          scope: {
            apiKey,
            orgId: acme.id,
            projectId: acme.projectId,
            consumerUserId: acme.consumerUserId,
          },
          email: singleOrg.email,
          organization: acme.name,
        }),
        listOrganizations: async () => [acme, globex].map(({ id, name }) => ({ id, name })),
        resolveConsumerProject: async (_apiKey, orgId) => {
          resolved.push(orgId);
          const org = [acme, globex].find((item) => item.id === orgId)!;
          return { projectId: org.projectId, consumerUserId: org.consumerUserId };
        },
      },
      "uak_secret",
      "key",
    );
    assert.deepEqual(account, { ...singleOrg, source: "key", orgs: [acme, globex] });
    assert.deepEqual(resolved, [globex.id], "the default org's project is already known");
  });

  test("keeps the default organization alone when listing fails at sign-in", async () => {
    const account = await quietly(() =>
      signedInAccount(
        {
          resolveAccount: async (apiKey) => ({
            scope: {
              apiKey,
              orgId: acme.id,
              projectId: acme.projectId,
              consumerUserId: acme.consumerUserId,
            },
            email: singleOrg.email,
            organization: acme.name,
          }),
          listOrganizations: async () => {
            throw new Error("Composio returned 500");
          },
          resolveConsumerProject: async () => {
            throw new Error("not called");
          },
        },
        "uak_secret",
        "browser",
      ),
    );
    assert.deepEqual(account, singleOrg);
  });

  describe("refresh", () => {
    let directory: string;
    let store: CredentialStore;
    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), "paseo-composio-"));
      store = new CredentialStore(join(directory, "credentials.json"));
    });
    afterEach(() => rm(directory, { recursive: true, force: true }));

    function directoryApi(listed: Organization[][]) {
      const resolved: string[] = [];
      const api = {
        resolved,
        listOrganizations: async () => (listed.shift() ?? []).map(({ id, name }) => ({ id, name })),
        resolveConsumerProject: async (_apiKey: string, orgId: string) => {
          resolved.push(orgId);
          const org = [acme, globex, initech].find((item) => item.id === orgId)!;
          return { projectId: org.projectId, consumerUserId: org.consumerUserId };
        },
      };
      return api;
    }

    test("adds a new organization and drops one that disappeared", async () => {
      await store.write(twoOrgs);
      const api = directoryApi([[acme, { ...initech, name: "Initech" }]]);
      await new OrgDirectory(api, store).refresh();
      const stored = await store.read();
      assert.deepEqual(stored, { ...twoOrgs, orgs: [acme, initech] });
      assert.deepEqual(api.resolved, [initech.id], "known organizations are not resolved again");
    });

    test("reads an old single-organization file as one organization and adds the rest", async () => {
      const { orgs: _none, ...legacy } = twoOrgs;
      await writeFile(join(directory, "credentials.json"), `${JSON.stringify(legacy)}\n`);
      const before = await store.read();
      assert.equal(before?.kind, "account");
      assert.deepEqual(organizations(before as AccountCredentials), [acme]);
      await new OrgDirectory(directoryApi([[acme, globex]]), store).refresh();
      assert.deepEqual(await store.read(), { ...singleOrg, orgs: [acme, globex] });
    });

    test("keeps the stored list when listing fails, and never outlives a sign-out", async () => {
      await store.write(twoOrgs);
      const failing = new OrgDirectory(
        {
          listOrganizations: async () => {
            throw new Error("Composio returned 500");
          },
          resolveConsumerProject: async () => ({ projectId: "", consumerUserId: "" }),
        },
        store,
      );
      await quietly(() => failing.refresh());
      assert.deepEqual(await store.read(), twoOrgs);

      const { promise, resolve } = Promise.withResolvers<{ id: string; name: string }[]>();
      const slow = new OrgDirectory(
        { listOrganizations: () => promise, resolveConsumerProject: async () => acme },
        store,
      );
      const refresh = slow.refresh();
      assert.equal(slow.refresh(), refresh, "a refresh in flight is shared");
      await new Promise((settled) => setImmediate(settled));
      await store.remove();
      resolve([{ id: acme.id, name: acme.name }]);
      await refresh;
      assert.equal(await store.read(), null);
    });
  });
});

describe("organization settings", () => {
  test("uses every organization and adds it to new agents, with the default as primary", () => {
    const entries = orgEntries({ ...twoOrgs, orgs: [globex, acme] }, defaults);
    assert.deepEqual(
      entries.map(({ id, slug, use, addToNewAgents, primary }) => ({
        id,
        slug,
        use,
        addToNewAgents,
        primary,
      })),
      [
        { id: acme.id, slug: "acme", use: true, addToNewAgents: true, primary: true },
        { id: globex.id, slug: "globexcorp", use: true, addToNewAgents: true, primary: false },
      ],
    );
  });

  test("moves the primary to the chosen organization, or on if it is not in use", () => {
    const primary = (settings: OrgSettings) =>
      orgEntries(twoOrgs, settings).find((entry) => entry.primary)?.id;
    assert.equal(primary({ orgs: {}, primaryOrg: globex.id }), globex.id);
    assert.equal(primary({ orgs: {}, primaryOrg: "ok_gone" }), acme.id);
    assert.equal(
      primary({ orgs: { [acme.id]: { use: false, addToNewAgents: true } }, primaryOrg: null }),
      globex.id,
    );
  });

  test("honours a sole organization's stored switches", async () => {
    // Globex was the primary and Acme was switched off; then Globex left the list.
    const stored: OrgSettings = {
      orgs: { [acme.id]: { use: false, addToNewAgents: true } },
      primaryOrg: globex.id,
    };
    const onlyAcme = { ...twoOrgs, orgs: [acme] };
    const [entry] = orgEntries(onlyAcme, stored);
    assert.deepEqual([entry?.use, entry?.primary], [false, false]);
    assert.equal(await withComposio(request("claude"), onlyAcme, sessionApi(), stored), undefined);
  });

  test("makes slugs fit server and command names, and unique", () => {
    const slugs = orgSlugs([
      { id: "a", name: "Acme" },
      { id: "b", name: "ACME!" },
      { id: "c", name: "21 Jump Street" },
      { id: "d", name: "Ünïcode" },
      { id: "e", name: "none" },
      { id: "f", name: "" },
      { id: "g", name: "Acme 2" },
      { id: "h", name: "International Business Machines" },
    ]);
    assert.deepEqual(Object.fromEntries(slugs), {
      a: "acme",
      b: "acme2",
      c: "org21jumpstr",
      d: "ncode",
      e: "none",
      f: "org",
      g: "acme22",
      h: "internationa",
    });
  });
});

describe("agents with several organizations", () => {
  test("one organization gives exactly the server and prompt it gave before", async () => {
    for (const credentials of [singleOrg, { ...singleOrg, orgs: [acme] }]) {
      const api = sessionApi();
      const result = await withComposio(request("claude"), credentials, api, defaults);
      assert.deepEqual(result, {
        config: {
          provider: "claude",
          cwd: "/work",
          mcpServers: {
            composio: {
              type: "http",
              url: "https://backend.composio.dev/tool_router/pr_acme/mcp",
              headers: {
                "x-user-api-key": "uak_secret",
                "x-org-id": acme.id,
                "x-project-id": acme.projectId,
              },
            },
          },
          systemPrompt: mentionInstructions,
        },
      });
    }
  });

  test("gives each organization its own server, session, and line in the prompt", async () => {
    const api = sessionApi();
    const result = await withComposio(
      request("claude", { systemPrompt: "Be brief." }),
      twoOrgs,
      api,
      defaults,
    );
    const servers = result?.config.mcpServers ?? {};
    assert.deepEqual(Object.keys(servers), ["composio", "composio_globexcorp"]);
    assert.deepEqual(servers.composio_globexcorp, {
      type: "http",
      url: "https://backend.composio.dev/tool_router/pr_globex/mcp",
      headers: {
        "x-user-api-key": "uak_secret",
        "x-org-id": globex.id,
        "x-project-id": globex.projectId,
      },
    });
    assert.deepEqual(
      api.scopes.map((scope) => [scope.orgId, scope.projectId, scope.consumerUserId]),
      [
        [acme.id, acme.projectId, acme.consumerUserId],
        [globex.id, globex.projectId, globex.consumerUserId],
      ],
    );
    const prompt = result?.config.systemPrompt ?? "";
    assert.ok(prompt.startsWith("Be brief.\n\n"));
    assert.match(prompt, /`composio` for Acme, with app commands such as `\/gmail`/);
    assert.match(
      prompt,
      /`composio_globexcorp` for Globex Corp, with app commands such as `\/globexcorp-gmail`/,
    );
    assert.match(prompt, /ask the user which organization to use/);
    for (const secret of ["uak_secret", acme.id, globex.id, acme.projectId, globex.projectId]) {
      assert.ok(!prompt.includes(secret), `the prompt carries no ${secret}`);
    }
  });

  test("names Codex servers apart from Composio's own", async () => {
    const result = await withComposio(request("codex"), twoOrgs, sessionApi(), defaults);
    assert.deepEqual(Object.keys(result?.config.mcpServers ?? {}), [
      "paseo_composio",
      "paseo_composio_globexcorp",
    ]);
    assert.match(result?.config.systemPrompt ?? "", /`paseo_composio_globexcorp` for Globex Corp/);
    assert.equal(mcpServerName("codex", { slug: "acme", primary: true }), "paseo_composio");
  });

  test("follows the switches: not in use, not added, and another primary", async () => {
    const servers = async (settings: OrgSettings) =>
      Object.keys(
        (await withComposio(request("claude"), twoOrgs, sessionApi(), settings))?.config
          .mcpServers ?? {},
      );
    assert.deepEqual(
      await servers({
        orgs: { [globex.id]: { use: false, addToNewAgents: true } },
        primaryOrg: null,
      }),
      ["composio"],
    );
    assert.deepEqual(
      await servers({
        orgs: { [globex.id]: { use: true, addToNewAgents: false } },
        primaryOrg: null,
      }),
      ["composio"],
    );
    assert.deepEqual(await servers({ orgs: {}, primaryOrg: globex.id }), [
      "composio",
      "composio_acme",
    ]);
    const none = await withComposio(request("claude"), twoOrgs, sessionApi(), {
      orgs: {
        [acme.id]: { use: true, addToNewAgents: false },
        [globex.id]: { use: true, addToNewAgents: false },
      },
      primaryOrg: null,
    });
    assert.equal(none, undefined);
  });

  test("an organization the settings leave out keeps the single-organization prompt", async () => {
    const result = await withComposio(request("claude"), twoOrgs, sessionApi(), {
      orgs: { [globex.id]: { use: false, addToNewAgents: true } },
      primaryOrg: null,
    });
    assert.equal(result?.config.systemPrompt, mentionInstructions);
  });

  test("an organization whose session fails is skipped; all failing is an error", async () => {
    const partial = await quietly(() =>
      withComposio(request("claude"), twoOrgs, sessionApi([globex.id]), defaults),
    );
    assert.deepEqual(Object.keys(partial?.config.mcpServers ?? {}), ["composio"]);
    assert.doesNotMatch(partial?.config.systemPrompt ?? "", /globex/i);
    await assert.rejects(
      quietly(() =>
        withComposio(request("claude"), twoOrgs, sessionApi([acme.id, globex.id]), defaults),
      ),
      /Composio returned 503/,
    );
  });

  test("leaves an agent alone that already names one of its servers", async () => {
    const own = { type: "http" as const, url: "https://example.com/mcp" };
    assert.equal(
      await withComposio(
        request("claude", { mcpServers: { composio_globexcorp: own } }),
        twoOrgs,
        sessionApi(),
        defaults,
      ),
      undefined,
    );
  });

  test("a consumer key keeps its single shared endpoint", async () => {
    const consumer = { kind: "consumer_key" as const, key: "ck_1" };
    const result = await withComposio(request("claude"), consumer, sessionApi(), {
      orgs: { [acme.id]: { use: false, addToNewAgents: false } },
      primaryOrg: globex.id,
    });
    assert.deepEqual(result, {
      config: {
        provider: "claude",
        cwd: "/work",
        mcpServers: {
          composio: {
            type: "http",
            url: "https://connect.composio.dev/mcp",
            headers: { "x-consumer-api-key": "ck_1" },
          },
        },
        systemPrompt: mentionInstructions,
      },
    });
  });
});

describe("app commands and rows with several organizations", () => {
  const entry = (slug: string, name: string) => ({ slug, name, logo: null, connected: true });
  const toolkits = [entry("gmail", "Gmail"), entry("googlecalendar", "Google Calendar")];
  const used = [
    { slug: "acme", name: "Acme", primary: true, apps: ["gmail", "googlecalendar"] },
    { slug: "globexcorp", name: "Globex Corp", primary: false, apps: ["gmail", "custom_1"] },
  ];

  test("keeps /<app> for the primary and prefixes other organizations' apps", () => {
    assert.deepEqual(
      orgCommands(toolkits, used).map((command) => [command.name, command.org?.slug]),
      [
        ["globexcorp-custom-1", "globexcorp"],
        ["globexcorp-gmail", "globexcorp"],
        ["gmail", "acme"],
        ["google-calendar", "acme"],
      ],
    );
    assert.equal(
      commandPrompt(toolkits[0]!, "", used[1]),
      "Use my Gmail through Composio in the Globex Corp organization (toolkit `gmail`): " +
        "Show me what you can do with my Gmail.",
    );
  });

  test("a command a slug makes collide falls back to the toolkit slug or is left out", () => {
    const calendar = [entry("googlecalendar", "Google Calendar"), entry("gcal", "Calendar")];
    const colliding = [
      { slug: "google", name: "Google", primary: false, apps: ["gcal"] },
      { slug: "acme", name: "Acme", primary: true, apps: ["googlecalendar"] },
    ];
    assert.deepEqual(
      orgCommands(calendar, colliding).map((command) => [command.name, command.org?.slug]),
      [
        ["google-calendar", "acme"],
        ["google-gcal", "google"],
      ],
    );
  });

  test("one organization gives the same commands and prompts as before", () => {
    const commands = orgCommands(toolkits, [used[0]!]);
    assert.deepEqual(
      commands.map((command) => [command.name, command.org]),
      [
        ["gmail", undefined],
        ["google-calendar", undefined],
      ],
    );
    assert.equal(
      commandPrompt(toolkits[0]!, "send it"),
      "Use my Gmail through Composio (toolkit `gmail`): send it",
    );
  });

  test("names the organization on a row only when several are in use", () => {
    const index = new ToolkitIndex(toolkits);
    const input = { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }] };
    const call = (name: string) =>
      parseCall({
        name,
        status: "completed",
        error: null,
        detail: { type: "unknown", input, output: null },
      })!;
    const label = (name: string, orgs = used) => {
      const parsed = call(name);
      return describeCall(parsed, index, callOrg(parsed, orgs)).label;
    };
    assert.equal(
      label("mcp__composio_globexcorp__COMPOSIO_MULTI_EXECUTE_TOOL"),
      "Gmail · Globex Corp",
    );
    assert.equal(
      label("paseo_composio_globexcorp.COMPOSIO_MULTI_EXECUTE_TOOL"),
      "Gmail · Globex Corp",
    );
    assert.equal(label("mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL"), "Gmail · Acme");
    assert.equal(label("paseo_composio.COMPOSIO_MULTI_EXECUTE_TOOL"), "Gmail · Acme");
    assert.equal(label("mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL", [used[0]!]), "Gmail");
    assert.equal(call("mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL").server, "composio");
    // Another connector whose server name ends in `composio` names no organization.
    assert.equal(label("mcp__claude_ai_composio__COMPOSIO_MULTI_EXECUTE_TOOL"), "Gmail");
  });
});
