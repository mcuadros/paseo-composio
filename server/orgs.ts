import {
  orgChoice,
  orgSlugs,
  primaryOrgId,
  type OrgChoice,
  type OrgSettings,
} from "../shared/orgs";
import type { AccountScope, ComposioApi } from "./composio-api";
import {
  organizations,
  type AccountCredentials,
  type CredentialStore,
  type Organization,
} from "./credentials";

type DiscoveryApi = Pick<ComposioApi, "listOrganizations" | "resolveConsumerProject">;

/** An organization with its slug, its switches, and whether it is the primary. */
export interface OrgEntry extends Organization, OrgChoice {
  slug: string;
  primary: boolean;
  default: boolean;
}

/** The account's organizations under the host's settings: the primary first, then by name. */
export function orgEntries(credentials: AccountCredentials, settings: OrgSettings): OrgEntry[] {
  const orgs = organizations(credentials);
  const slugs = orgSlugs(orgs);
  const primary = primaryOrgId(orgs, credentials.orgId, settings);
  return orgs
    .map((org) => ({
      ...org,
      ...orgChoice(settings, org.id),
      slug: slugs.get(org.id)!,
      primary: org.id === primary,
      default: org.id === credentials.orgId,
    }))
    .sort(
      (left, right) =>
        Number(right.primary) - Number(left.primary) || left.name.localeCompare(right.name),
    );
}

export function orgScope(credentials: AccountCredentials, org: Organization): AccountScope {
  return {
    apiKey: credentials.apiKey,
    orgId: org.id,
    projectId: org.projectId,
    consumerUserId: org.consumerUserId,
  };
}

/** The organizations a new agent gets: every organization in use and added to new agents. */
export function orgsForAgent(entries: readonly OrgEntry[]) {
  return entries.filter((entry) => entry.use && entry.addToNewAgents);
}

/**
 * Lists the organizations a key reaches. Known organizations keep their consumer project; a new
 * one is resolved, and skipped for now if that fails.
 */
export async function discoverOrganizations(
  api: DiscoveryApi,
  apiKey: string,
  known: readonly Organization[],
): Promise<Organization[]> {
  const listed = await api.listOrganizations(apiKey);
  const resolved = await Promise.all(
    listed.map(async ({ id, name }) => {
      const previous = known.find((org) => org.id === id);
      if (previous) return { ...previous, name };
      try {
        return { id, name, ...(await api.resolveConsumerProject(apiKey, id)) };
      } catch (error) {
        console.error(`Composio organization ${name} not added:`, (error as Error).message);
        return null;
      }
    }),
  );
  return resolved.filter((org) => org !== null);
}

/** A signed-in account with every organization it reaches, or its default alone if listing fails. */
export async function signedInAccount(
  api: Pick<ComposioApi, "resolveAccount"> & DiscoveryApi,
  apiKey: string,
  source: AccountCredentials["source"],
): Promise<AccountCredentials> {
  const resolved = await api.resolveAccount(apiKey);
  const account: AccountCredentials = {
    kind: "account",
    source,
    ...resolved.scope,
    email: resolved.email,
    organization: resolved.organization,
  };
  try {
    const orgs = await discoverOrganizations(api, apiKey, organizations(account));
    return withDefault(account, orgs);
  } catch (error) {
    console.error("Composio organizations not listed:", (error as Error).message);
    return account;
  }
}

/** The default organization always stays in the list, even if listing missed it. */
function withDefault(account: AccountCredentials, orgs: Organization[]): AccountCredentials {
  const listed = orgs.find((org) => org.id === account.orgId);
  if (!listed)
    return { ...account, orgs: [...organizations({ ...account, orgs: undefined }), ...orgs] };
  return { ...account, organization: listed.name, orgs };
}

/** Re-reads the account's organizations into the store; one refresh runs at a time. */
export class OrgDirectory {
  private running: Promise<void> | null = null;

  constructor(
    private readonly api: DiscoveryApi,
    private readonly store: Pick<CredentialStore, "read" | "update">,
  ) {}

  /** Never rejects: a failed refresh keeps the stored list for the next one. */
  refresh(): Promise<void> {
    this.running ??= this.run()
      .catch((error: Error) =>
        console.error("Composio organizations not refreshed:", error.message),
      )
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async run() {
    const credentials = await this.store.read();
    if (credentials?.kind !== "account") return;
    const orgs = await discoverOrganizations(
      this.api,
      credentials.apiKey,
      organizations(credentials),
    );
    await this.store.update((current) => {
      // Signed out or signed in again meanwhile: the result belongs to a key no longer in use.
      if (current?.kind !== "account" || current.apiKey !== credentials.apiKey) return null;
      const next = withDefault(current, orgs);
      return JSON.stringify(next) === JSON.stringify(current) ? null : next;
    });
  }
}
