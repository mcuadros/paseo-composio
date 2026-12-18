import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { commandPrompt, orgCommands, type AppCommand } from "../shared/commands";
import * as rpc from "../shared/composio";

const refreshMs = 10 * 60_000;
let refresh: () => void = () => {};

/** Re-reads the connected apps now, as after sign-in or sign-out. */
export function refreshAppCommands() {
  refresh();
}

/** What a registered command does; a change re-registers it. */
const commandKey = ({ app, org }: AppCommand) =>
  `${org?.slug ?? ""}:${org?.name ?? ""}:${app.slug}`;

/**
 * Registers `/gmail`, `/calendar`, … for the connected apps, `/<org>-gmail` for organizations
 * other than the primary, and follows connection changes.
 */
export function addAppCommands(client: PluginClientContext) {
  const registered = new Map<string, { key: string; cleanup: PluginCleanup }>();
  let stopped = false;

  async function sync() {
    let toolkits, orgs;
    try {
      ({ toolkits, orgs } = await client.rpc(rpc.toolkits, {}));
    } catch (error) {
      // Signed out or offline: keep the current commands and try again later.
      console.warn("Composio app commands not refreshed:", (error as Error).message);
      return;
    }
    if (stopped) return;
    const wanted = new Map(orgCommands(toolkits, orgs).map((command) => [command.name, command]));
    for (const [name, entry] of registered) {
      const command = wanted.get(name);
      if (command && commandKey(command) === entry.key) continue;
      void entry.cleanup();
      registered.delete(name);
    }
    for (const [name, command] of wanted) {
      if (registered.has(name)) continue;
      const { app, org } = command;
      try {
        const cleanup = client.addSlashCommand({
          name,
          description: `Use ${app.name}${org ? ` in ${org.name}` : ""} through Composio`,
          argumentHint: "what to do",
          context: "agent",
          onSubmit: ({ paseo, agent, args }) =>
            paseo.agents.ref(agent.id).send(commandPrompt(app, args, org)),
        });
        registered.set(name, { key: commandKey(command), cleanup });
      } catch (error) {
        // Another plugin can own the same name; the other apps still get theirs.
        console.warn(`Composio command /${name} not added:`, (error as Error).message);
      }
    }
  }

  void sync();
  const timer = setInterval(() => void sync(), refreshMs);
  refresh = () => void sync();
  return () => {
    stopped = true;
    clearInterval(timer);
    refresh = () => {};
    for (const entry of registered.values()) void entry.cleanup();
    registered.clear();
  };
}
