import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

const organization = z.object({
  id: z.string().min(1),
  name: z.string(),
  projectId: z.string().min(1),
  consumerUserId: z.string().min(1),
});
/** An organization the account reaches, with the consumer project agents act in. */
export type Organization = z.infer<typeof organization>;

const stored = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("account"),
    /** `browser` keys were minted for this host and are revoked on sign-out. */
    source: z.enum(["browser", "key"]),
    apiKey: z.string().min(1),
    orgId: z.string().min(1),
    projectId: z.string().min(1),
    consumerUserId: z.string().min(1),
    email: z.string(),
    /** `orgId`, `projectId`, `consumerUserId`, and `organization` are the account's default org. */
    organization: z.string(),
    /** Every organization the key reaches. Files written before discovery have none. */
    orgs: z.array(organization).optional(),
  }),
  z.object({ kind: z.literal("consumer_key"), key: z.string().min(1) }),
]);
export type Credentials = z.infer<typeof stored>;
export type AccountCredentials = Extract<Credentials, { kind: "account" }>;

/** The account's organizations; credentials without a list have their default org alone. */
export function organizations(credentials: AccountCredentials): Organization[] {
  return (
    credentials.orgs ?? [
      {
        id: credentials.orgId,
        name: credentials.organization,
        projectId: credentials.projectId,
        consumerUserId: credentials.consumerUserId,
      },
    ]
  );
}

/**
 * Paseo keeps managed Git and npm checkouts under `<PASEO_HOME>/plugins/<id>`, so the credential
 * lives beside that tree rather than inside it, where an update or removal would replace it.
 */
export function defaultCredentialsPath() {
  return join(
    process.env.PASEO_HOME ?? join(homedir(), ".paseo"),
    "plugin-data",
    "composio",
    "credentials.json",
  );
}

/** One private file per daemon: every client and agent of the host shares the connection. */
export class CredentialStore {
  // Changes run one at a time, so a refresh cannot write back credentials a sign-out removed.
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {}

  private serialize<Result>(change: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(change, change);
    this.queue = result.catch(() => {});
    return result;
  }

  async read(): Promise<Credentials | null> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    return stored.parse(JSON.parse(text));
  }

  write(credentials: Credentials) {
    return this.serialize(() => this.replace(credentials));
  }

  /** Rewrites the stored credentials with `change`'s result; null leaves the file as it is. */
  update(change: (current: Credentials | null) => Credentials | null) {
    return this.serialize(async () => {
      const next = change(await this.read());
      if (next) await this.replace(next);
    });
  }

  private async replace(credentials: Credentials) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(stored.parse(credentials))}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      await rename(temporary, this.path);
      await chmod(this.path, 0o600);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }

  remove() {
    return this.serialize(() =>
      unlink(this.path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      }),
    );
  }
}
