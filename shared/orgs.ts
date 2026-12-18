/** A Composio organization as the plugin names it. */
export interface OrgName {
  id: string;
  name: string;
}

/** The per-organization switches. A missing entry means both are on. */
export interface OrgChoice {
  use: boolean;
  addToNewAgents: boolean;
}

export interface OrgSettings {
  orgs: Record<string, OrgChoice>;
  primaryOrg: string | null;
}

export function orgChoice(settings: Pick<OrgSettings, "orgs">, id: string): OrgChoice {
  return settings.orgs[id] ?? { use: true, addToNewAgents: true };
}

/**
 * Short names for server names and commands: `Globex Corp` → `globexcorp`.
 * Only letters and digits, so they fit every provider's MCP server names and Paseo's command names.
 * Collisions get a number, assigned in organization id order so names stay put across refreshes.
 */
export function orgSlugs(orgs: readonly OrgName[]): Map<string, string> {
  const taken = new Set<string>();
  const slugs = new Map<string, string>();
  for (const org of [...orgs].sort((left, right) => left.id.localeCompare(right.id))) {
    let base = org.name.toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (!/^[a-z]/.test(base)) base = `org${base}`;
    // Tool names such as `mcp__composio_<slug>__COMPOSIO_MANAGE_CONNECTIONS` stay under the
    // 64 characters some model APIs allow.
    base = base.slice(0, 12);
    let slug = base;
    for (let suffix = 2; taken.has(slug); suffix += 1) slug = `${base}${suffix}`;
    taken.add(slug);
    slugs.set(org.id, slug);
  }
  return slugs;
}

/**
 * The organization whose server and commands keep the plain names: the chosen one, else the
 * account's default, else the first, among organizations in use.
 */
export function primaryOrgId(
  orgs: readonly OrgName[],
  defaultOrgId: string,
  settings: OrgSettings,
): string | undefined {
  const used = orgs.filter((org) => orgChoice(settings, org.id).use);
  return (
    used.find((org) => org.id === settings.primaryOrg) ??
    used.find((org) => org.id === defaultOrgId) ??
    used[0]
  )?.id;
}

/** Organization names go into agent prompts; keep them to one plain line. */
export function displayName(name: string) {
  return (
    name
      .replace(/[`\s]+/g, " ")
      .trim()
      .slice(0, 60) || "Unnamed organization"
  );
}
