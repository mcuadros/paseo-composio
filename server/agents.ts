import type { PluginBeforeRequests } from "@getpaseo/plugin/server";
import { mentionInstructions, orgInstructions } from "../shared/commands";
import type { OrgSettings } from "../shared/orgs";
import { connectMcpUrl, scopeHeaders, type ComposioApi } from "./composio-api";
import type { Credentials } from "./credentials";
import { orgEntries, orgScope, orgsForAgent, type OrgEntry } from "./orgs";

type AgentCreateRequest = PluginBeforeRequests["agent.create"];

/**
 * Codex keeps MCP OAuth tokens by server name. Someone who once signed Codex in to Composio's own
 * `composio` server would otherwise send that token here, so Codex gets a separate name.
 */
export function mcpServerName(provider: string, org?: Pick<OrgEntry, "slug" | "primary">) {
  const base = provider === "codex" ? "paseo_composio" : "composio";
  return org && !org.primary ? `${base}_${org.slug}` : base;
}

/**
 * Paseo rejects an agent whose provider cannot take MCP servers. Pi takes them only with its MCP
 * extension, and ACP providers can opt out through `supportsMcpServers: false`.
 */
export function acceptsMcpServers(config: AgentCreateRequest["config"]) {
  if (config.provider === "pi") return false;
  const options = config.providerOptions as Record<string, unknown> | undefined;
  return options?.supportsMcpServers !== false;
}

type McpServer = NonNullable<AgentCreateRequest["config"]["mcpServers"]>[string];

const noOrgSettings: OrgSettings = { orgs: {}, primaryOrg: null };

/**
 * Adds Composio to a new agent's MCP servers: one server per organization it gets, each with its
 * own session. An agent whose request already names one of those servers is left as it is.
 */
export async function withComposio(
  request: AgentCreateRequest,
  credentials: Credentials,
  api: Pick<ComposioApi, "createMcpSession">,
  settings: OrgSettings = noOrgSettings,
): Promise<AgentCreateRequest | undefined> {
  const { config } = request;
  if (config.internal || !acceptsMcpServers(config)) return undefined;
  if (credentials.kind !== "account") {
    const name = mcpServerName(config.provider);
    if (config.mcpServers?.[name]) return undefined;
    const server = {
      type: "http" as const,
      url: connectMcpUrl,
      headers: { "x-consumer-api-key": credentials.key },
    };
    return withServers(request, { [name]: server }, mentionInstructions);
  }
  const entries = orgEntries(credentials, settings);
  const orgs = orgsForAgent(entries).map((org) => ({
    org,
    name: mcpServerName(config.provider, org),
  }));
  if (orgs.length === 0 || orgs.some(({ name }) => config.mcpServers?.[name])) return undefined;
  const sessions = await Promise.allSettled(
    orgs.map(({ org }) => api.createMcpSession(orgScope(credentials, org))),
  );
  const servers: Record<string, McpServer> = {};
  const added: { org: OrgEntry; name: string }[] = [];
  sessions.forEach((session, position) => {
    const { org, name } = orgs[position]!;
    if (session.status === "rejected") {
      // The other organizations still work; this one is missing from the agent. A single
      // organization's error reaches the caller instead.
      if (orgs.length > 1)
        console.error(
          `Composio organization ${org.name} was not added to the new agent:`,
          (session.reason as Error).message,
        );
      return;
    }
    servers[name] = {
      type: "http",
      url: session.value,
      headers: scopeHeaders(orgScope(credentials, org)),
    };
    added.push({ org, name });
  });
  if (added.length === 0) throw (sessions[0] as PromiseRejectedResult).reason;
  // With one organization in use, agents read exactly what they did before organizations.
  const single = entries.filter((entry) => entry.use).length === 1 && added[0]!.org.primary;
  return withServers(
    request,
    servers,
    single
      ? mentionInstructions
      : orgInstructions(added.map(({ org, name }) => ({ server: name, ...org }))),
  );
}

function withServers(
  request: AgentCreateRequest,
  servers: Record<string, McpServer>,
  instructions: string,
): AgentCreateRequest {
  const { config } = request;
  return {
    ...request,
    config: {
      ...config,
      mcpServers: { ...config.mcpServers, ...servers },
      systemPrompt: config.systemPrompt
        ? `${config.systemPrompt}\n\n${instructions}`
        : instructions,
    },
  };
}
