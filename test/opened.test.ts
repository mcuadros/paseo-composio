import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import type { AccountScope } from "../server/composio-api";
import type { AccountCredentials } from "../server/credentials";
import {
  OpenedSessions,
  savedAgent,
  withComposioOnOpen,
  within,
  type OpenRequest,
} from "../server/opened";
import { mentionInstructions } from "../shared/commands";
import type { OrgSettings } from "../shared/orgs";

const acme = { id: "ok_acme", name: "Acme", projectId: "pr_acme", consumerUserId: "u-acme" };
const globex = {
  id: "ok_globex",
  name: "Globex",
  projectId: "pr_globex",
  consumerUserId: "u-globex",
};
const account: AccountCredentials = {
  kind: "account",
  source: "browser",
  apiKey: "uak_secret",
  orgId: acme.id,
  projectId: acme.projectId,
  consumerUserId: acme.consumerUserId,
  email: "ada@example.com",
  organization: acme.name,
  orgs: [acme, globex],
};
const defaults: OrgSettings = { orgs: {}, primaryOrg: null };

let directory: string;
let sessions: OpenedSessions;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "paseo-composio-open-"));
  sessions = new OpenedSessions(join(directory, "plugin-data", "opened.json"));
  mock.method(console, "error", () => undefined);
});
afterEach(async () => {
  mock.restoreAll();
  await rm(directory, { recursive: true, force: true });
});

/** Every session gets another address, as Composio does. */
function sessionApi(fail: string[] = [], hang: string[] = []) {
  const scopes: AccountScope[] = [];
  return {
    scopes,
    createMcpSession: async (scope: AccountScope) => {
      scopes.push(scope);
      if (fail.includes(scope.orgId)) throw new Error("unreachable");
      if (hang.includes(scope.orgId)) await new Promise(() => undefined);
      return `https://backend.composio.dev/${scope.projectId}/${scopes.length}/mcp`;
    },
  };
}

function open(changes: Partial<OpenRequest> = {}): OpenRequest {
  return {
    agentId: "agent-1",
    provider: "codex",
    reason: "resume",
    purpose: "interactive",
    capabilities: { mcpServers: true },
    mcpServers: {},
    ...changes,
  };
}

async function save(servers: Record<string, unknown> | undefined, extra: object = {}) {
  await mkdir(join(directory, "agents", "home-project"), { recursive: true });
  await writeFile(
    join(directory, "agents", "home-project", "agent-1.json"),
    JSON.stringify({
      id: "agent-1",
      provider: "codex",
      config: { model: "m", mcpServers: servers },
      ...extra,
    }),
  );
}
const composio = (org: { id: string }) => ({
  type: "http",
  url: "https://backend.composio.dev/saved/mcp",
  headers: { "x-user-api-key": "uak_secret", "x-org-id": org.id },
});
const run = (
  request: OpenRequest,
  api: ReturnType<typeof sessionApi>,
  settings = defaults,
  credentials: Parameters<typeof withComposioOnOpen>[1] = account,
) =>
  withComposioOnOpen(request, credentials, settings, {
    api,
    sessions,
    saved: (id) => savedAgent(id, join(directory, "agents")),
    orgTimeoutMs: 50,
  });

describe("an existing agent that opens", () => {
  test("gets every organization when it was created without Composio", async () => {
    await save(undefined);
    const result = await run(open({ appendSystemPrompt: ["Be brief."] }), sessionApi());
    assert.deepEqual(Object.keys(result!.mcpServers), ["paseo_composio", "paseo_composio_globex"]);
    assert.deepEqual(result!.mcpServers.paseo_composio_globex, {
      type: "http",
      url: "https://backend.composio.dev/pr_globex/2/mcp",
      headers: {
        "x-user-api-key": "uak_secret",
        "x-org-id": globex.id,
        "x-project-id": globex.projectId,
      },
    });
    assert.equal(result!.appendSystemPrompt![0], "Be brief.");
    assert.match(
      result!.appendSystemPrompt![1]!,
      /`paseo_composio` for Acme.*`paseo_composio_globex` for Globex/,
    );
  });

  test("gets only the organization it lacks, never a name it has saved", async () => {
    await save({ paseo_composio: composio(acme), other: { type: "stdio", command: "x" } });
    const api = sessionApi();
    const result = await run(open(), api);
    assert.deepEqual(Object.keys(result!.mcpServers), ["paseo_composio_globex"]);
    assert.deepEqual(
      api.scopes.map((scope) => scope.orgId),
      [globex.id],
    );
    assert.match(result!.appendSystemPrompt![0]!, /`paseo_composio` for Acme/);
  });

  test("keeps saved names apart when the primary organization changed since", async () => {
    await save({ paseo_composio: composio(globex) });
    const result = await run(open(), sessionApi());
    assert.deepEqual(Object.keys(result!.mcpServers), ["paseo_composio_acme"]);
    assert.match(
      result!.appendSystemPrompt![0]!,
      /`paseo_composio_acme` for Acme.*`paseo_composio` for Globex/,
    );
  });

  test("recognizes an organization saved under another provider's name", async () => {
    await save({ composio: composio(acme), composio_globex: composio(globex) });
    assert.equal(await run(open(), sessionApi()), undefined);
  });

  test("is left alone when it has every organization, or a switch is off", async () => {
    await save({ paseo_composio: composio(acme) });
    const off = { orgs: { [globex.id]: { use: true, addToNewAgents: false } }, primaryOrg: null };
    const api = sessionApi();
    assert.equal(await run(open(), api, off), undefined);
    await save({ paseo_composio: composio(acme), paseo_composio_globex: composio(globex) });
    assert.equal(await run(open(), api), undefined);
    assert.equal(api.scopes.length, 0);
  });

  test("gets the same answer every time, also after the plugin restarts", async () => {
    await save(undefined);
    const api = sessionApi();
    const first = await run(open(), api);
    sessions = new OpenedSessions(join(directory, "plugin-data", "opened.json"));
    const again = await run(open({ reason: "refresh" }), api);
    assert.deepEqual(again!.mcpServers, first!.mcpServers);
    assert.deepEqual(again!.appendSystemPrompt, first!.appendSystemPrompt);
    assert.equal(api.scopes.length, 2);
  });

  test("still gets one organization when the other cannot be reached", async () => {
    await save(undefined);
    const result = await run(open(), sessionApi([globex.id]));
    assert.deepEqual(Object.keys(result!.mcpServers), ["paseo_composio"]);
    assert.equal(
      await run(open({ agentId: "agent-1" }), sessionApi([acme.id, globex.id])).then(
        (value) => Object.keys(value!.mcpServers).length,
      ),
      1,
    );
  });

  test("keeps the organizations it has when another one hangs", async () => {
    await save(undefined);
    const first = await run(open(), sessionApi([globex.id]));
    const again = await run(open({ reason: "refresh" }), sessionApi([], [globex.id]));
    assert.deepEqual(again!.mcpServers, first!.mcpServers);
  });

  test("keeps them when it changes provider, which Paseo calls a creation", async () => {
    await save({ paseo_composio: composio(acme) });
    const switched = await run(open({ reason: "create", provider: "claude" }), sessionApi());
    assert.deepEqual(Object.keys(switched!.mcpServers), ["composio_globex"]);
    // The same provider: `agent.create` has just served it, and the record does not show it yet.
    assert.equal(await run(open({ reason: "create" }), sessionApi()), undefined);
  });

  test("reads as before with one organization or a consumer key", async () => {
    await save(undefined);
    const one = await run(open(), sessionApi(), defaults, { ...account, orgs: [acme] });
    assert.deepEqual(one!.appendSystemPrompt, [mentionInstructions]);
    const key = { kind: "consumer_key" as const, key: "ck_1" };
    const consumer = await run(open({ provider: "claude" }), sessionApi(), defaults, key);
    assert.deepEqual(Object.keys(consumer!.mcpServers), ["composio"]);
    await save({ composio: { type: "http", url: "u", headers: { "x-consumer-api-key": "ck_1" } } });
    assert.equal(await run(open({ provider: "claude" }), sessionApi(), defaults, key), undefined);
    assert.equal(await run(open({ provider: "codex" }), sessionApi(), defaults, key), undefined);
  });
});

describe("opens that get nothing", () => {
  test("an agent being created, its history, and providers without MCP", async () => {
    const api = sessionApi();
    await mkdir(join(directory, "agents"), { recursive: true });
    assert.equal(await run(open({ reason: "create" }), api), undefined);
    await save(undefined);
    for (const request of [
      open({ reason: "create" }),
      open({ purpose: "history" }),
      open({ provider: "pi" }),
      open({ capabilities: { mcpServers: false } }),
      open({ capabilities: undefined }),
    ])
      assert.equal(await run(request, api), undefined);
    assert.equal(api.scopes.length, 0);
  });

  test("an agent whose saved servers cannot be told, except an import", async () => {
    await mkdir(join(directory, "agents"), { recursive: true });
    assert.equal(await run(open(), sessionApi()), undefined);
    assert.equal(await run(open({ agentId: "../agent-1" }), sessionApi()), undefined);
    const imported = await run(open({ reason: "import" }), sessionApi());
    assert.equal(Object.keys(imported!.mcpServers).length, 2);
    await save(undefined, { internal: true });
    assert.equal(await run(open(), sessionApi()), undefined);
    const path = join(directory, "agents", "home-project", "agent-1.json");
    await writeFile(path, '{"x-user-api-key":uak_secret}');
    await assert.rejects(run(open(), sessionApi()), (error: Error) => {
      assert.doesNotMatch(error.message, /uak/);
      return true;
    });
  });
});

describe("opened sessions", () => {
  test("are private, without the key, and forget the oldest agents", async () => {
    const path = join(directory, "plugin-data", "opened.json");
    const small = new OpenedSessions(path, 2);
    await Promise.all(["a", "b", "c"].map((id) => small.add(id, { org: `https://x/${id}` })));
    assert.deepEqual(await small.get("a"), {});
    assert.deepEqual(await small.get("c"), { org: "https://x/c" });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await save(undefined);
    await run(open(), sessionApi());
    assert.doesNotMatch(await readFile(path, "utf8"), /uak_secret/);
  });

  test("survive a file that cannot be read now, and start again from a damaged one", async () => {
    const path = join(directory, "plugin-data", "opened.json");
    await mkdir(path, { recursive: true });
    await assert.rejects(sessions.add("a", { org: "https://x/a" }));
    assert.deepEqual(await sessions.get("a"), {});
    assert.deepEqual(await readdir(join(directory, "plugin-data")), ["opened.json"]);
    await rm(path, { recursive: true });
    await writeFile(path, "{");
    await sessions.add("a", { org: "https://x/a" });
    assert.deepEqual(await sessions.get("a"), { org: "https://x/a" });
  });

  test("a slow Composio gives up", async () => {
    await assert.rejects(within(5, new Promise(() => undefined)), /took too long/);
    assert.equal(await within(1_000, Promise.resolve(1)), 1);
  });
});

describe("the plugin's open hook", () => {
  const home = process.env.PASEO_HOME;
  let settings: { status: string; values: OrgSettings & { addToNewAgents: boolean } };
  let stop: () => unknown;
  let hook: (event: { request: OpenRequest }) => Promise<OpenRequest | undefined>;

  beforeEach(async () => {
    process.env.PASEO_HOME = directory;
    settings = { status: "ready", values: { ...defaults, addToNewAgents: true } };
    await mkdir(join(directory, "plugin-data", "composio"), { recursive: true });
    await writeFile(
      join(directory, "plugin-data", "composio", "credentials.json"),
      JSON.stringify(account),
    );
    await save(undefined);
    let sessionsCreated = 0;
    mock.method(globalThis, "fetch", async (url: URL) =>
      url.pathname.endsWith("/tool_router/session")
        ? Response.json({ mcp: { url: `https://backend.composio.dev/${(sessionsCreated += 1)}` } })
        : new Response("{}", { status: 503 }),
    );
    const hooks = new Map<string, typeof hook>();
    stop = contribute({
      handle: () => undefined,
      registerSettings: () => ({ read: async () => settings }),
      before: (name: string, handler: typeof hook) => hooks.set(name, handler),
    } as unknown as PluginServerContext);
    hook = hooks.get("agent.session_open")!;
  });
  afterEach(async () => {
    await stop();
    if (home === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = home;
  });

  test("adds the servers, unless the switch is off or nobody signed in", async () => {
    const result = await hook({ request: open() });
    assert.deepEqual(Object.keys(result!.mcpServers), ["paseo_composio", "paseo_composio_globex"]);
    settings.values.addToNewAgents = false;
    assert.equal(await hook({ request: open() }), undefined);
    settings.values.addToNewAgents = true;
    await rm(join(directory, "plugin-data", "composio", "credentials.json"));
    assert.equal(await hook({ request: open() }), undefined);
  });

  test("never throws, which would keep the agent from opening", async () => {
    await writeFile(join(directory, "agents", "home-project", "agent-1.json"), "{");
    assert.equal(await hook({ request: open() }), undefined);
    await save(undefined);
    await rm(join(directory, "plugin-data"), { recursive: true });
    await writeFile(join(directory, "plugin-data"), "");
    assert.equal(await hook({ request: open() }), undefined);
  });
});
