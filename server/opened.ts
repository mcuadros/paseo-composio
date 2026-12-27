import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { mentionInstructions, orgInstructions } from "../shared/commands";
import type { OrgSettings } from "../shared/orgs";
import { mcpServerName } from "./agents";
import { connectMcpUrl, scopeHeaders, type ComposioApi } from "./composio-api";
import type { Credentials } from "./credentials";
import { orgEntries, orgScope, orgsForAgent, type OrgEntry } from "./orgs";

/** The part of Paseo's session-open request this module reads and changes. */
export interface OpenRequest {
  agentId: string;
  provider: string;
  reason: "create" | "resume" | "refresh" | "import";
  purpose: "interactive" | "history";
  capabilities?: { mcpServers: boolean };
  appendSystemPrompt?: string[];
  mcpServers: Record<string, unknown>;
}

/** What Paseo saved with an agent that matters here. */
export interface SavedAgent {
  provider?: string;
  /** Each MCP server's name with the Composio organization its headers select. */
  servers: Map<string, string | undefined>;
}

type HttpServer = { type: "http"; url: string; headers: Record<string, string> };

const agentRecord = z.object({
  provider: z.string().optional(),
  internal: z.boolean().nullish(),
  config: z
    .object({
      mcpServers: z
        .record(
          z.string(),
          z.object({ headers: z.record(z.string(), z.string()).optional().catch(undefined) }),
        )
        .nullish(),
    })
    .nullish(),
});

const paseoHome = () => process.env.PASEO_HOME ?? join(homedir(), ".paseo");

/**
 * Reads which MCP servers Paseo saved with an agent. Paseo's API leaves them out, because their
 * headers carry keys, and refuses to open an agent when a plugin adds a name it already has.
 * Returns null when that cannot be told, and for Paseo's internal agents.
 */
export async function savedAgent(
  agentId: string,
  directory = join(paseoHome(), "agents"),
): Promise<SavedAgent | null> {
  if (!/^[\w-]+$/.test(agentId)) return null;
  const projects = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    projects
      .filter((entry) => entry.isDirectory())
      .map((entry) =>
        readFile(join(directory, entry.name, `${agentId}.json`), "utf8").catch((error) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        }),
      ),
  );
  const found = files.filter((file) => file !== null);
  if (found.length === 0) return null;
  const agent: SavedAgent = { servers: new Map() };
  for (const file of found) {
    const { internal, provider, config } = parseRecord(file);
    if (internal) return null;
    agent.provider = provider;
    for (const [name, server] of Object.entries(config?.mcpServers ?? {}))
      agent.servers.set(name, server.headers?.["x-org-id"]);
  }
  return agent;
}

function parseRecord(file: string) {
  try {
    return agentRecord.parse(JSON.parse(file));
  } catch {
    // The parser's message quotes the file, whose headers carry keys.
    throw new Error("Paseo's record of the agent cannot be read");
  }
}

/** A session belongs to one user of one organization. */
const sessionKey = (org: OrgEntry) => `${org.id}:${org.consumerUserId}`;

const sessionFile = z.record(z.string(), z.record(z.string(), z.string()));
type OpenedFile = z.infer<typeof sessionFile>;

/**
 * The Composio session each existing agent got, by organization and user. After a plugin restarts, Paseo
 * asks it again about every open agent and reopens those whose answer changed, so an agent keeps
 * its session's address.
 */
export class OpenedSessions {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly path = join(paseoHome(), "plugin-data", "composio", "opened.json"),
    private readonly limit = 5_000,
  ) {}

  async get(agentId: string): Promise<Record<string, string>> {
    return (await this.read().catch(() => ({}) as OpenedFile))[agentId] ?? {};
  }

  /** Adds an agent's sessions; past the limit, those given longest ago leave. */
  add(agentId: string, urls: Record<string, string>): Promise<void> {
    const write = this.tail.then(async () => {
      const { [agentId]: known, ...others } = await this.read();
      const entries = [...Object.entries(others), [agentId, { ...known, ...urls }] as const];
      const temporary = `${this.path}.${randomUUID()}`;
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporary, JSON.stringify(Object.fromEntries(entries.slice(-this.limit))), {
          mode: 0o600,
        });
        await chmod(temporary, 0o600);
        await rename(temporary, this.path);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
    });
    this.tail = write.catch(() => undefined);
    return write;
  }

  /** A missing or damaged file is empty; one that cannot be read now fails, so `add` keeps it. */
  private async read(): Promise<OpenedFile> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    try {
      return sessionFile.parse(JSON.parse(text));
    } catch {
      return {};
    }
  }
}

interface OpenDependencies {
  api: Pick<ComposioApi, "createMcpSession">;
  sessions: Pick<OpenedSessions, "get" | "add">;
  saved?: (agentId: string) => Promise<SavedAgent | null>;
  /** How long one organization may take before the agent opens without it. */
  orgTimeoutMs?: number;
}

/**
 * Gives an existing agent the organizations it lacks, for this open only: nothing is saved with
 * the agent. An agent being created already got them from `withComposio`; Paseo also calls it a
 * creation when an existing agent changes provider, which that hook does not see.
 */
export async function withComposioOnOpen<Request extends OpenRequest>(
  request: Request,
  credentials: Credentials,
  settings: OrgSettings,
  { api, sessions, saved = savedAgent, orgTimeoutMs = 5_000 }: OpenDependencies,
): Promise<Request | undefined> {
  const { agentId, provider, reason } = request;
  if (request.purpose !== "interactive") return undefined;
  if (provider === "pi" || !request.capabilities?.mcpServers) return undefined;
  const agent = await saved(agentId);
  if (reason === "create" && (!agent?.provider || agent.provider === provider)) return undefined;
  // An imported session is a new agent: Paseo has saved nothing for it yet.
  if (!agent && reason !== "import") return undefined;
  const present: SavedAgent["servers"] = agent?.servers ?? new Map();

  if (credentials.kind !== "account") {
    const name = mcpServerName(provider);
    // The agent can have it under the name of the provider it was created with.
    if (["codex", "claude"].some((other) => present.has(mcpServerName(other)))) return undefined;
    const headers = { "x-consumer-api-key": credentials.key };
    return opened(request, { [name]: { type: "http", url: connectMcpUrl, headers } }, [
      mentionInstructions,
    ]);
  }

  const entries = orgEntries(credentials, settings);
  const holder = new Map([...present].map(([name, org]) => [org, name]));
  const known = await sessions.get(agentId);
  const servers: Record<string, HttpServer> = {};
  const created: Record<string, string> = {};
  const listed: { org: OrgEntry; name: string }[] = [];
  const wanted = orgsForAgent(entries).filter((org) => !holder.has(org.id));
  const urls = await Promise.allSettled(
    wanted.map(
      async (org) =>
        known[sessionKey(org)] ??
        within(orgTimeoutMs, api.createMcpSession(orgScope(credentials, org))),
    ),
  );
  for (const org of entries) {
    const name = holder.get(org.id);
    if (name) listed.push({ org, name });
  }
  urls.forEach((url, position) => {
    const org = wanted[position]!;
    if (url.status === "rejected") {
      console.error(
        `Composio organization ${org.name} was not added to agent ${agentId}:`,
        (url.reason as Error).message,
      );
      return;
    }
    // The plain name can belong to an organization that was the primary when the agent was created.
    const name = [
      mcpServerName(provider, org),
      mcpServerName(provider, { ...org, primary: false }),
    ].find((candidate) => !present.has(candidate));
    if (!name) return;
    servers[name] = {
      type: "http",
      url: url.value,
      headers: scopeHeaders(orgScope(credentials, org)),
    };
    if (!known[sessionKey(org)]) created[sessionKey(org)] = url.value;
    listed.push({ org, name });
  });
  if (Object.keys(servers).length === 0) return undefined;
  if (Object.keys(created).length > 0) await sessions.add(agentId, created);
  const single = entries.filter((entry) => entry.use).length === 1 && listed[0]!.org.primary;
  listed.sort((left, right) => entries.indexOf(left.org) - entries.indexOf(right.org));
  return opened(request, servers, [
    single
      ? mentionInstructions
      : orgInstructions(listed.map(({ org, name }) => ({ server: name, ...org }))),
  ]);
}

function opened<Request extends OpenRequest>(
  request: Request,
  servers: Record<string, HttpServer>,
  instructions: string[],
): Request {
  return {
    ...request,
    mcpServers: { ...request.mcpServers, ...servers },
    appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...instructions],
  };
}

/** Rejects when `work` takes longer: an agent's open waits for the plugin, and fails with it. */
export async function within<Value>(milliseconds: number, work: Promise<Value>): Promise<Value> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Composio took too long")), milliseconds);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
