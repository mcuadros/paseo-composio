import {
  openExternalUrl,
  useRpc,
  useSettings,
  type PluginScreenProps,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/react-native";
import {
  ExternalLink,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import type { RpcOutput } from "@getpaseo/plugin";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Image, ScrollView, View } from "react-native";
import * as rpc from "../shared/composio";
import { orgChoice, primaryOrgId } from "../shared/orgs";
import { refreshAppCommands } from "./commands";
import { toolkitsKey } from "./timeline";
import { ToolsModal } from "./tools";

type Status = RpcOutput<typeof rpc.status>;
type Connection = NonNullable<Status["connection"]>;
type Org = RpcOutput<typeof rpc.apps>["orgs"][number];
type App = Org["apps"][number];

const statusKey = ["composio", "status"];
const appsKey = ["composio", "apps"];
const dashboardUrl = "https://dashboard.composio.dev";

/** The sidebar screen: Paseo's centered 720px detail column around the settings content. */
export function ComposioScreen(props: PluginScreenProps) {
  const { theme, layout } = props;
  const styles = useMemo(
    () => ({
      scroll: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: {
        alignItems: "center" as const,
        paddingHorizontal: layout.compact ? 16 : 24,
        paddingVertical: layout.compact ? 16 : 32,
      },
      column: { width: "100%" as const, maxWidth: 720 },
    }),
    [theme, layout.compact],
  );
  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
      <View style={styles.column}>
        <ComposioPage {...props} />
      </View>
    </ScrollView>
  );
}

/** Settings content. Paseo's settings shell supplies the frame for the settings screen. */
export function ComposioPage(props: PluginSurfaceProps) {
  const readStatus = useRpc(rpc.status);
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: statusKey,
    queryFn: () => readStatus({}),
    // Poll only while a browser sign-in waits for approval. Approval happens in another tab or
    // app, so keep polling while this one is in the background.
    refetchInterval: (query) => (query.state.data?.login ? 2_000 : false),
    refetchIntervalInBackground: true,
  });
  const setStatus = (next: Status) => {
    queryClient.setQueryData(statusKey, next);
    void queryClient.invalidateQueries({ queryKey: appsKey });
    void queryClient.invalidateQueries({ queryKey: toolkitsKey });
    refreshAppCommands();
  };

  if (status.isPending)
    return (
      <SettingsSection title="Composio">
        <SettingsCard>
          <SettingsRow label="Loading..." />
        </SettingsCard>
      </SettingsSection>
    );
  if (status.isError)
    return (
      <SettingsSection title="Composio">
        <SettingsCard>
          <SettingsAction
            label="Unable to reach Composio on this host"
            error={status.error.message}
            actionLabel="Retry"
            onPress={() => void status.refetch()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  return status.data.connection ? (
    <Connected {...props} connection={status.data.connection} onStatus={setStatus} />
  ) : (
    <SignIn {...props} status={status.data} onStatus={setStatus} />
  );
}

function SignIn({
  host,
  status,
  onStatus,
}: PluginSurfaceProps & { status: Status; onStatus(status: Status): void }) {
  const toast = useToast();
  const startLogin = useRpc(rpc.startLogin);
  const cancelLogin = useRpc(rpc.cancelLogin);
  const saveKey = useRpc(rpc.saveKey);
  const input = useRef<SettingsInputHandle>(null);
  const [key, setKey] = useState("");
  const start = useMutation({
    mutationFn: () => startLogin({}),
    onSuccess: async (login) => {
      onStatus({ ...status, login, loginError: null });
      await openBrowser(login.url);
    },
  });
  const cancel = useMutation({ mutationFn: () => cancelLogin({}), onSuccess: onStatus });
  const save = useMutation({
    mutationFn: () => saveKey({ key: key.trim() }),
    onSuccess: (next) => {
      input.current?.replaceText("");
      setKey("");
      onStatus(next);
    },
  });

  async function openBrowser(url: string) {
    try {
      await openExternalUrl(url);
    } catch {
      toast.error("Unable to open the browser. Copy the link instead.");
    }
  }

  async function copyLink(url: string) {
    try {
      await copyText(url);
      toast.show("Sign-in link copied", { variant: "success" });
    } catch {
      toast.error("Unable to copy. Use Open again instead.");
    }
  }

  const { login } = status;
  return (
    <>
      <SettingsSection
        title="Composio"
        info={`Sign in once for ${host.label}. Every Paseo app and agent on this host uses the same connection.`}
      >
        <SettingsCard>
          {login ? (
            [
              <SettingsAction
                key="waiting"
                label="Waiting for approval"
                hint={`Approve code ${login.code} in Composio`}
                actionLabel="Open again"
                onPress={() => void openBrowser(login.url)}
              />,
              <SettingsAction
                key="copy"
                label="Sign-in link"
                hint="Open it on any device signed in to Composio"
                actionLabel="Copy link"
                onPress={() => void copyLink(login.url)}
              />,
              <SettingsAction
                key="cancel"
                label="Cancel sign-in"
                actionLabel={cancel.isPending ? "Cancelling..." : "Cancel"}
                disabled={cancel.isPending}
                error={cancel.error?.message}
                onPress={() => cancel.mutate()}
              />,
            ]
          ) : (
            <SettingsAction
              label="Sign in with browser"
              hint={`Connects ${host.label} to your Composio account`}
              actionLabel={start.isPending ? "Opening..." : "Sign in"}
              disabled={start.isPending}
              error={start.error?.message ?? status.loginError}
              onPress={() => start.mutate()}
            />
          )}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection
        title="Use a key instead"
        info="Find your consumer key in Composio under Settings, Sessions & API Key. A consumer key gives agents Composio, but this page lists your apps only after browser sign-in."
      >
        <SettingsCard>
          <SettingsInput
            ref={input}
            label="Consumer key"
            hint="A ck_ consumer key or a uak_ user API key"
            placeholder="ck_..."
            secureTextEntry
            disabled={save.isPending}
            onChangeText={setKey}
          />
          <SettingsAction
            label="Save key"
            hint="Composio checks the key before it is saved"
            actionLabel={save.isPending ? "Saving..." : "Save"}
            disabled={!key.trim() || save.isPending}
            error={save.error?.message}
            onPress={() => save.mutate()}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

function Connected({
  connection,
  onStatus,
  ...props
}: PluginSurfaceProps & { connection: Connection; onStatus(status: Status): void }) {
  const settings = useSettings(rpc.agentSettings);
  const signOutRpc = useRpc(rpc.signOut);
  const signOut = useMutation({ mutationFn: () => signOutRpc({}), onSuccess: onStatus });
  const account = connection.kind === "account" ? connection : null;
  return (
    <>
      <SettingsSection
        title="Composio"
        info={`${props.host.label} keeps this connection for every Paseo app and agent on the host.`}
      >
        <SettingsCard>
          <SettingsAction
            label={account?.email ?? "Consumer key"}
            hint={`${account ? `${account.organization} · ` : ""}Connected on ${props.host.label}`}
            actionLabel={signOut.isPending ? "Signing out..." : "Sign out"}
            disabled={signOut.isPending}
            error={signOut.error?.message}
            onPress={() => signOut.mutate()}
          />
          {settings.status === "ready" ? (
            <SettingsSwitch
              label="Add to agents"
              hint="Agents on this host get Composio's MCP tools, existing ones when they open"
              value={settings.values.addToNewAgents}
              disabled={settings.saving}
              error={settings.saveError}
              onValueChange={(addToNewAgents) =>
                void settings.save({ ...settings.values, addToNewAgents }, settings.revision)
              }
            />
          ) : (
            <SettingsRow
              label="Add to agents"
              hint={settings.status === "loading" ? "Loading..." : undefined}
              error={settings.status === "loading" ? undefined : settings.error}
            />
          )}
        </SettingsCard>
      </SettingsSection>
      {account ? (
        <Orgs {...props} />
      ) : (
        <SettingsSection title="Apps">
          <SettingsCard>
            <SettingsRow
              label="Apps are listed after browser sign-in"
              hint="Sign out, then sign in with your browser to see your apps and tools here"
            />
          </SettingsCard>
        </SettingsSection>
      )}
    </>
  );
}

/** The account's apps; with several organizations, one section per organization. */
function Orgs(props: PluginSurfaceProps) {
  const settings = useSettings(rpc.agentSettings);
  const listApps = useRpc(rpc.apps);
  const apps = useQuery({ queryKey: appsKey, queryFn: () => listApps({}) });
  const [selected, setSelected] = useState<{ app: App; org: string } | null>(null);
  const onTools = (org: string) => (app: App) => setSelected({ app, org });
  const orgs = apps.data?.orgs ?? [];
  // A sole organization shows its switches too while one is off, so it can be turned back on.
  const switches =
    orgs.length > 1 ||
    (settings.status === "ready" &&
      orgs.some((org) => {
        const choice = orgChoice(settings.values, org.id);
        return !choice.use || !choice.addToNewAgents;
      }));
  return (
    <>
      {apps.isPending ? (
        <AppsSection>
          <SettingsRow label="Loading apps..." />
        </AppsSection>
      ) : apps.isError ? (
        <AppsSection>
          <SettingsAction
            label="Unable to load apps"
            error={apps.error.message}
            actionLabel="Retry"
            onPress={() => void apps.refetch()}
          />
        </AppsSection>
      ) : switches ? (
        <OrgSections
          {...props}
          orgs={orgs}
          onRetry={() => void apps.refetch()}
          onTools={onTools}
        />
      ) : (
        <AppsSection>
          <AppRows
            {...props}
            org={orgs[0] ?? null}
            onRetry={() => void apps.refetch()}
            onTools={onTools(orgs[0]?.id ?? "")}
          />
        </AppsSection>
      )}
      {selected ? (
        <ToolsModal {...props} {...selected} onClose={() => setSelected(null)} />
      ) : null}
    </>
  );
}

function AppsSection({ title = "Apps", children }: { title?: string; children: ReactNode }) {
  return (
    <SettingsSection
      title={title}
      info="Apps you connected in Composio. Agents can connect another app when a task needs it."
      trailing={<ExternalLink href={dashboardUrl}>Manage</ExternalLink>}
    >
      <SettingsCard>{children}</SettingsCard>
    </SettingsSection>
  );
}

/** Each organization's switches and apps, the primary first. */
function OrgSections({
  orgs,
  onRetry,
  onTools,
  ...props
}: PluginSurfaceProps & {
  orgs: Org[];
  onRetry(): void;
  onTools(org: string): (app: App) => void;
}) {
  const settings = useSettings(rpc.agentSettings);
  const queryClient = useQueryClient();
  if (settings.status !== "ready")
    return (
      <AppsSection>
        <SettingsRow
          label="Organizations"
          hint={settings.status === "loading" ? "Loading..." : undefined}
          error={settings.status === "loading" ? undefined : settings.error}
        />
      </AppsSection>
    );
  const { values, revision } = settings;
  const primary = primaryOrgId(orgs, orgs.find((org) => org.default)?.id ?? "", values);
  async function save(next: typeof values) {
    await settings.save(next, revision);
    // Organizations in use decide the app list and the app commands.
    void queryClient.invalidateQueries({ queryKey: appsKey });
    void queryClient.invalidateQueries({ queryKey: toolkitsKey });
    refreshAppCommands();
  }
  function choose(org: Org, change: Partial<ReturnType<typeof orgChoice>>) {
    const choice = { ...orgChoice(values, org.id), ...change };
    void save({ ...values, orgs: { ...values.orgs, [org.id]: choice } });
  }
  const sorted = [...orgs].sort(
    (left, right) => Number(right.id === primary) - Number(left.id === primary),
  );
  return sorted.map((org) => {
    const choice = orgChoice(values, org.id);
    const isPrimary = org.id === primary;
    return (
      <AppsSection key={org.id} title={isPrimary ? `${org.name} · Primary` : org.name}>
        <SettingsSwitch
          label="Use"
          hint={
            isPrimary
              ? "The primary organization's apps are /<app> commands"
              : `Lists its apps as /${org.slug}-<app> commands`
          }
          value={choice.use}
          // Pick another primary before turning this one off.
          disabled={settings.saving || isPrimary}
          error={settings.saveError}
          onValueChange={(use) => choose(org, { use })}
        />
        <SettingsSwitch
          label="Add to agents"
          hint={
            isPrimary
              ? "Agents get this organization's tools"
              : `Agents get this organization's tools as composio_${org.slug}`
          }
          value={choice.use && choice.addToNewAgents}
          disabled={settings.saving || !choice.use}
          onValueChange={(addToNewAgents) => choose(org, { addToNewAgents })}
        />
        {!isPrimary && choice.use ? (
          <SettingsAction
            label="Primary"
            hint="Its apps keep /<app> commands and agents see it as composio"
            actionLabel="Make primary"
            disabled={settings.saving}
            onPress={() => void save({ ...values, primaryOrg: org.id })}
          />
        ) : null}
        {choice.use ? (
          <AppRows
            {...props}
            org={org}
            onRetry={onRetry}
            onTools={onTools(org.id)}
          />
        ) : null}
      </AppsSection>
    );
  });
}

function AppRows({
  org,
  theme,
  onRetry,
  onTools,
}: PluginSurfaceProps & { org: Org | null; onRetry(): void; onTools(app: App): void }) {
  if (org?.error)
    return (
      <SettingsAction
        label="Unable to load apps"
        error={org.error}
        actionLabel="Retry"
        onPress={onRetry}
      />
    );
  if (!org || org.apps.length === 0)
    return (
      <SettingsRow
        label="No apps connected yet"
        hint="Agents ask you to connect an app when a task needs it"
      />
    );
  return org.apps.map((app) => (
    <View key={app.slug} style={appRowStyle}>
      <AppLogo app={app} theme={theme} />
      <View style={appActionStyle}>
        <SettingsAction
          label={app.name}
          hint={appHint(app)}
          error={
            app.accounts.some((account) => account.status === "ACTIVE")
              ? undefined
              : "Expired. Reconnect it in Composio"
          }
          actionLabel="Tools"
          onPress={() => onTools(app)}
        />
      </View>
    </View>
  ));
}

// SettingsAction has no leading slot; its row supplies the 16px inset after the logo.
const appRowStyle = { flexDirection: "row", alignItems: "center", paddingLeft: 16 } as const;
const appActionStyle = { flex: 1, minWidth: 0 } as const;
const logoSize = 28;

/** Composio's toolkit logo, or a blank tile of the same size so labels stay aligned. */
function AppLogo({ app, theme }: { app: App; theme: PluginSurfaceProps["theme"] }) {
  const [failed, setFailed] = useState(false);
  const frame = { width: logoSize, height: logoSize, borderRadius: 6 };
  if (!app.logo || failed) {
    return <View style={[frame, { backgroundColor: theme.colors.surface2 }]} />;
  }
  return (
    <Image
      source={{ uri: app.logo }}
      style={frame}
      resizeMode="contain"
      accessibilityIgnoresInvertColors
      onError={() => setFailed(true)}
    />
  );
}

function appHint(app: App) {
  const labels = [...new Set(app.accounts.flatMap((account) => account.label ?? []))];
  const expired = app.accounts.filter((account) => account.status !== "ACTIVE").length;
  const accounts = app.accounts.length === 1 ? "1 account" : `${app.accounts.length} accounts`;
  return [
    labels.length > 0 ? labels.join(", ") : accounts,
    expired > 0 && expired < app.accounts.length ? `${expired} expired` : null,
    app.toolsCount === null ? null : `${app.toolsCount} tools`,
  ]
    .filter(Boolean)
    .join(" · ");
}
