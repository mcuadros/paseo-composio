import { displayName } from "./orgs";
import type { ToolkitEntry } from "./timeline";

/** The organization an app command acts in, when the host uses several. */
export interface CommandOrg {
  slug: string;
  name: string;
  primary: boolean;
}

export interface AppCommand {
  name: string;
  app: ToolkitEntry;
  org?: CommandOrg;
}

/** `Google Calendar` → `google-calendar`, `Better Stack MCP` → `better-stack-mcp`. */
function commandName(text: string) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Paseo's rule for command names.
const validName = /^[a-z][a-z0-9-]*$/;

/**
 * One slash command per connected app, named after the app. A name two apps share, or one that
 * cannot be a command such as `90-10`, falls back to the slug; apps with neither get none.
 */
export function appCommands(entries: readonly ToolkitEntry[]): AppCommand[] {
  const connected = entries.filter((entry) => entry.connected);
  const counts = new Map<string, number>();
  for (const app of connected) {
    counts.set(commandName(app.name), (counts.get(commandName(app.name)) ?? 0) + 1);
  }
  return connected
    .map((app) => {
      const name = commandName(app.name);
      return {
        name: counts.get(name) === 1 && validName.test(name) ? name : commandName(app.slug),
        app,
      };
    })
    .filter((command) => validName.test(command.name))
    .sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * App commands for each organization in use: the primary's apps keep `/<app>`, another
 * organization's are `/<slug>-<app>`. With one organization, the same commands as `appCommands`.
 */
export function orgCommands(
  entries: readonly ToolkitEntry[],
  orgs: readonly (CommandOrg & { apps: readonly string[] })[],
): AppCommand[] {
  if (orgs.length <= 1) return appCommands(entries);
  const bySlug = new Map(entries.map((entry) => [entry.slug, entry]));
  const taken = new Set<string>();
  const commands: AppCommand[] = [];
  // The primary's commands claim their names first. Another organization's command that a slug
  // makes collide, such as `/google-calendar` from slug `google` and app Calendar, falls back to
  // the app's toolkit slug, and is left out if that collides too.
  for (const { apps, ...org } of [...orgs].sort((left, right) => +right.primary - +left.primary)) {
    const own = appCommands(
      apps.map((slug) => ({
        ...(bySlug.get(slug) ?? { slug, name: slug, logo: null }),
        connected: true,
      })),
    );
    for (const command of own) {
      const prefix = org.primary ? "" : `${org.slug}-`;
      const name = [`${prefix}${command.name}`, `${prefix}${commandName(command.app.slug)}`].find(
        (candidate) => !taken.has(candidate) && validName.test(candidate),
      );
      if (!name) continue;
      taken.add(name);
      commands.push({ name, app: command.app, org });
    }
  }
  return commands.sort((left, right) => left.name.localeCompare(right.name));
}

export function commandPrompt(app: ToolkitEntry, args: string, org?: CommandOrg) {
  const request = args.trim() || `Show me what you can do with my ${app.name}.`;
  const where = org ? ` in the ${displayName(org.name)} organization` : "";
  return `Use my ${app.name} through Composio${where} (toolkit \`${app.slug}\`): ${request}`;
}

/** Lets agents read `/gmail` or `/google-calendar` anywhere in a message as a Composio app. */
export const mentionInstructions =
  "When the user writes `/name` for an app, such as `/gmail`, `/google-calendar`, or `/linear`, " +
  "they mean their app connected through the Composio MCP server, named by its app name or " +
  "Composio toolkit slug (`/google-calendar` is `googlecalendar`). Use the Composio tools for " +
  "that app.";

/** The mention instruction for an agent with several organizations, or a non-primary one. */
export function orgInstructions(
  servers: readonly { server: string; name: string; slug: string; primary: boolean }[],
) {
  const list = servers
    .map(({ server, name, slug, primary }) => {
      const example = `/${primary ? "" : `${slug}-`}gmail`;
      return `\`${server}\` for ${displayName(name)}, with app commands such as \`${example}\``;
    })
    .join("; ");
  return (
    "Composio connects the user's apps through one MCP server per Composio organization: " +
    `${list}. ` +
    "Use the organization the user names. When an app is connected in more than one organization " +
    "and the request does not say which, ask the user which organization to use. When the user " +
    "writes such a command anywhere in a message, they mean that app in that organization, named " +
    "by its app name or Composio toolkit slug (`/google-calendar` is `googlecalendar`). Use that " +
    "organization's Composio tools for that app."
  );
}
