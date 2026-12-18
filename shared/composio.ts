import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const empty = z.object({});

export const connectionView = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("account"),
    email: z.string(),
    organization: z.string(),
  }),
  z.object({ kind: z.literal("consumer_key") }),
]);

export const loginView = z.object({
  url: z.string().url(),
  code: z.string(),
  expiresAt: z.string(),
});

export const statusView = z.object({
  connection: connectionView.nullable(),
  login: loginView.nullable(),
  loginError: z.string().nullable(),
});

export const status = defineRpc({ name: "composio.status", input: empty, output: statusView });

export const startLogin = defineRpc({
  name: "composio.login.start",
  input: empty,
  output: loginView,
});

export const cancelLogin = defineRpc({
  name: "composio.login.cancel",
  input: empty,
  output: statusView,
});

export const saveKey = defineRpc({
  name: "composio.key.save",
  input: z.object({
    key: z
      .string()
      .trim()
      .max(500)
      .regex(/^(ck|uak)_[A-Za-z0-9_-]+$/u, "Paste a consumer key (ck_) or a user API key (uak_)."),
  }),
  output: statusView,
});

export const signOut = defineRpc({ name: "composio.sign_out", input: empty, output: statusView });

export const appView = z.object({
  slug: z.string(),
  name: z.string(),
  logo: z.string().nullable(),
  toolsCount: z.number().nullable(),
  accounts: z.array(
    z.object({
      id: z.string(),
      label: z.string().nullable(),
      status: z.string(),
    }),
  ),
});

export const orgView = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  /** The account's default organization, which is the primary until the user picks another. */
  default: z.boolean(),
  /** Empty for an organization that is not in use. */
  apps: z.array(appView),
  error: z.string().nullable(),
});

/** Every organization the account reaches, the primary first. */
export const apps = defineRpc({
  name: "composio.apps",
  input: empty,
  output: z.object({ orgs: z.array(orgView) }),
});

export const toolkitSlug = z.string().regex(/^[a-z0-9_-]{1,100}$/u);

export const tools = defineRpc({
  name: "composio.tools",
  /** `org` is the organization id the app is connected in; the default organization without it. */
  input: z.object({ toolkit: toolkitSlug, org: z.string().max(100).optional() }),
  output: z.object({
    tools: z.array(z.object({ slug: z.string(), name: z.string(), description: z.string() })),
  }),
});

export const toolkitView = z.object({
  slug: z.string(),
  name: z.string(),
  logo: z.string().nullable(),
  connected: z.boolean(),
});

/** An organization in use, with the slugs of the apps connected in it. */
export const usedOrgView = z.object({
  slug: z.string(),
  name: z.string(),
  primary: z.boolean(),
  apps: z.array(z.string()),
});

/**
 * Every Composio app, for naming apps in tool calls, and the organizations in use, for app
 * commands. Both are empty without browser sign-in.
 */
export const toolkits = defineRpc({
  name: "composio.toolkits",
  input: empty,
  output: z.object({ toolkits: z.array(toolkitView), orgs: z.array(usedOrgView) }),
});

export const agentSettings = defineSettings({
  id: "agents",
  scope: "host",
  version: 1,
  schema: z.object({
    addToNewAgents: z.boolean().default(true),
    /** Per organization id; an organization without an entry has both switches on. */
    orgs: z
      .record(
        z.string(),
        z.object({
          use: z.boolean().default(true),
          addToNewAgents: z.boolean().default(true),
        }),
      )
      .default({}),
    /** Null until the user picks one; the account's default organization is the primary. */
    primaryOrg: z.string().nullable().default(null),
  }),
});
