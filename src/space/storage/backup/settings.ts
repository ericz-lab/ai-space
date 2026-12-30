import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, sep } from "node:path";
import type { ManagerGuard } from "../../auth/manager.ts";
import { bodyFields, type Fields } from "../../decode.ts";
import { editEnvFile, removeEnvText, setEnvText } from "../../env-file.ts";
import { expandHome } from "../../host-fs.ts";
import { json } from "../../http.ts";
import { readWorkspaceEnv } from "../../workspace.ts";
import type { S3Config } from "../types.ts";
import { missingArchiveTools } from "./archive.ts";
import { BACKUPS_OFF, backupConfig, defaultPrefix, s3FromEnv, targetId } from "./config.ts";
import { type BackupTarget, FileTarget, S3Target, parseTargetUrl } from "./target.ts";

/**
 * Settings → Backups (docs/backup.md#settings): where snapshots go, chosen in the browser. Every route
 * is the manager's (auth/manager.ts).
 *
 *   GET  /api/backups/settings        the target in force, never a secret
 *   POST /api/backups/settings/test   {kind, …}: write, read, list and delete one small object there
 *   PUT  /api/backups/settings        {kind, …}: test it, write it to the workspace `.env`, use it at once
 *   POST /api/backups/run             snapshot every app now, one after another
 *
 * A body is `{kind: "off"}`, `{kind: "dir", dir}` or `{kind: "s3", endpoint, region, bucket, prefix,
 * accessKeyId, secretAccessKey}`; keys left empty mean the ones in force. Keys go to SPACE_BACKUP_S3_*,
 * never to SPACE_S3_*: those are also what the apps' blob stores run on.
 */

export type BackupSettingsView = {
  kind: "off" | "s3" | "dir";
  /** The target's URL, null while backups are off. */
  target: string | null;
  dir: string;
  /** The directory is on the workspace's own disk, so it is lost with it. */
  sameDisk: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  /** Whether keys are there to use, and the end of the key's id. */
  hasKey: boolean;
  keyLast4: string;
  /** Variables set outside the workspace `.env`: the page cannot change them. */
  fixed: string[];
  /** Programs a backup needs that this machine lacks. */
  missing: string[];
  /** Apps still to be snapshotted by a run of all of them. */
  pending: number;
};

export type BackupSettingsOptions = {
  /** The Space's name, for the default prefix. */
  name: string;
  /** The workspace, which a target directory must be outside of. */
  home: string;
  envFile: string;
  /** The running environment: what is saved applies at once, and to the backup tasks' processes. */
  env: Record<string, string | undefined>;
  manager: ManagerGuard;
  /** Use the target the environment now names. */
  apply: () => Promise<void>;
  /** The apps with an enabled backup task, by task id. */
  tasks: () => string[];
  runNow: (taskId: string) => boolean;
  /** The ids of the tasks running now. */
  running: () => string[];
  /** How long one test may take. */
  testMs?: number;
  /** How long a change waits for a backup that is running. */
  waitMs?: number;
  pollMs?: number;
  log?: (line: string) => void;
};

const S3_VARS = ["SPACE_BACKUP_S3_ENDPOINT", "SPACE_BACKUP_S3_REGION", "SPACE_BACKUP_S3_ACCESS_KEY_ID", "SPACE_BACKUP_S3_SECRET_ACCESS_KEY"] as const;
const VARS = ["SPACE_BACKUP_URL", ...S3_VARS];
const ENV_BLOCK = { header: "# Backups, set in Settings", block: (key: string) => VARS.includes(key) };

type Req = Request & { params?: Record<string, string> };
/** What a request asks for: the variables to write (undefined removes one), and the target to test. */
type Wanted = { vars: Record<string, string | undefined>; target?: BackupTarget };

/** A refusal in words for the page. */
class SettingsError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export function createBackupSettingsRoutes(o: BackupSettingsOptions) {
  const log = o.log ?? ((l: string) => console.error(`[backup] ${l}`));
  const pollMs = o.pollMs ?? 500;
  let queue: string[] = [];
  let working = false;
  let saving = false;

  async function view(): Promise<BackupSettingsView> {
    const { url, s3 } = backupConfig(o.env, o.name);
    const at = url ? describe(url) : undefined;
    const file = await readWorkspaceEnv({ envFile: o.envFile });
    return {
      kind: at?.kind ?? "off",
      target: url || null,
      dir: at?.kind === "dir" ? at.dir : "",
      sameDisk: at?.kind === "dir" && (await sameDisk(at.dir, o.home)),
      endpoint: s3?.endpoint ?? "",
      region: s3?.region ?? "",
      bucket: at?.kind === "s3" ? at.bucket : (s3?.bucket ?? ""),
      prefix: at?.kind === "s3" ? at.prefix : defaultPrefix(o.name),
      hasKey: Boolean(s3),
      keyLast4: s3 && s3.accessKeyId.length >= 12 ? s3.accessKeyId.slice(-4) : "",
      fixed: VARS.filter((k) => o.env[k]?.trim() && file[k] === undefined),
      missing: missingArchiveTools(),
      pending: queue.length + (working ? 1 : 0),
    };
  }

  async function wanted(body: Fields | null): Promise<Wanted> {
    const field = (name: string): string => {
      const v = body?.[name] ?? "";
      if (typeof v !== "string" || v.length > 1000 || /[\x00-\x1f\x7f]/.test(v)) throw new SettingsError(`${name} must be one line of text`);
      return v.trim();
    };
    switch (body?.kind) {
      case "off":
        return { vars: { SPACE_BACKUP_URL: BACKUPS_OFF } };
      case "dir": {
        const target = new FileTarget(await checkedDir(field("dir"), o.home));
        return { vars: { SPACE_BACKUP_URL: target.url }, target };
      }
      case "s3": {
        const bucket = field("bucket");
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/.test(bucket)) throw new SettingsError("bucket must be the name of a bucket");
        const prefix = checkedPrefix(field("prefix") || defaultPrefix(o.name));
        const endpoint = checkedEndpoint(field("endpoint"), bucket);
        const region = field("region") || (endpoint.includes(".r2.cloudflarestorage.com") ? "auto" : "us-east-1");
        const current = backupConfig(o.env, o.name).s3;
        const id = field("accessKeyId");
        const secret = field("secretAccessKey");
        if (Boolean(id) !== Boolean(secret)) throw new SettingsError("give both the access key id and the secret access key, or neither to keep the ones in use");
        const accessKeyId = id || current?.accessKeyId;
        const secretAccessKey = secret || current?.secretAccessKey;
        if (!accessKeyId || !secretAccessKey) throw new SettingsError("the access key id and the secret access key are needed");
        const s3: S3Config = { accessKeyId, secretAccessKey, region, ...(endpoint ? { endpoint } : {}) };
        const target = new S3Target(bucket, prefix, s3, { retryDelaysMs: [] });
        // The workspace's own account stays the one source of its keys while it is what is used.
        const shared = s3FromEnv(o.env, "SPACE_S3_");
        const same = shared && shared.accessKeyId === accessKeyId && shared.secretAccessKey === secretAccessKey && (shared.endpoint ?? "") === endpoint && (shared.region ?? region) === region;
        const own = same ? [undefined, undefined, undefined, undefined] : [endpoint || undefined, region, accessKeyId, secretAccessKey];
        return { vars: { SPACE_BACKUP_URL: target.url, ...Object.fromEntries(S3_VARS.map((k, i) => [k, own[i]])) }, target };
      }
      default:
        throw new SettingsError("kind must be off, dir or s3");
    }
  }

  const probe = async (target: BackupTarget): Promise<void> => {
    try {
      await probeTarget(target, o.testMs ?? 20_000);
    } catch (e) {
      throw new SettingsError((e as Error).message, 422);
    }
  };

  async function test(req: Req): Promise<Response> {
    const { target } = await wanted(await bodyFields(req));
    if (!target) throw new SettingsError("there is nothing to test while backups are off");
    await probe(target);
    return json({ ok: true, target: target.url, sameDisk: target instanceof FileTarget && (await sameDisk(target.dir, o.home)) });
  }

  async function save(req: Req): Promise<Response> {
    if (saving) throw new SettingsError("another change is being saved", 409);
    saving = true;
    try {
      const want = await wanted(await bodyFields(req));
      const { fixed } = await view();
      if (fixed.length) throw new SettingsError(`${fixed.join(", ")} is set outside the workspace .env; change it there`, 409);
      if (want.target) await probe(want.target);
      // A snapshot on its way to the old target would be recorded as one in the new.
      queue = [];
      if (!(await settled())) throw new SettingsError("a backup is running; try again when it is done", 409);
      const before = targetId(backupConfig(o.env, o.name));
      const set = Object.fromEntries(Object.entries(want.vars).filter((e): e is [string, string] => e[1] !== undefined));
      const gone = Object.keys(want.vars).filter((k) => want.vars[k] === undefined);
      editEnvFile(o.envFile, (text) => setEnvText(gone.length ? removeEnvText(text, gone, ENV_BLOCK) : text, set, ENV_BLOCK), { create: true });
      for (const [k, v] of Object.entries(want.vars)) {
        if (v === undefined) delete o.env[k];
        else o.env[k] = v;
      }
      await o.apply();
      const now = backupConfig(o.env, o.name);
      const after = targetId(now);
      log(after ? `target set to ${now.url} in Settings` : "turned off in Settings");
      // A new target holds nothing yet: do not leave the apps without a backup until tonight.
      if (after && after !== before) runAll();
      return json({ ok: true, ...(await view()) });
    } finally {
      saving = false;
    }
  }

  async function settled(): Promise<boolean> {
    const until = Date.now() + (o.waitMs ?? 30_000);
    const busy = () => {
      const ids = new Set(o.tasks());
      return o.running().some((id) => ids.has(id));
    };
    while (busy()) {
      if (Date.now() >= until) return false;
      await Bun.sleep(pollMs);
    }
    return true;
  }

  /** Every app's backup task, one at a time: `runNow` itself knows no limit. */
  function runAll(): number {
    const waiting = new Set(queue);
    queue.push(...o.tasks().filter((id) => !waiting.has(id)));
    if (!working) void work();
    return queue.length + (working ? 1 : 0);
  }
  async function work(): Promise<void> {
    working = true;
    try {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        // Turned off or gone since it was queued.
        if (!o.tasks().includes(id)) continue;
        o.runNow(id);
        while (o.running().includes(id)) await Bun.sleep(pollMs);
      }
    } catch (e) {
      queue = [];
      log(`backing up every app stopped: ${(e as Error).message}`);
    } finally {
      working = false;
    }
  }

  async function run(): Promise<Response> {
    if (!backupConfig(o.env, o.name).url) throw new SettingsError("backups are off", 409);
    return json({ ok: true, pending: runAll() }, { status: 202 });
  }

  const guarded = (h: (req: Req) => Promise<Response>) => async (req: Req) => {
    const refused = await o.manager(req);
    if (refused) return refused;
    try {
      return await h(req);
    } catch (e) {
      return json({ ok: false, error: (e as Error).message }, { status: e instanceof SettingsError ? e.status : 500 });
    }
  };
  return {
    "/api/backups/settings": { GET: guarded(async () => json({ ok: true, ...(await view()) })), PUT: guarded(save) },
    "/api/backups/settings/test": { POST: guarded(test) },
    "/api/backups/run": { POST: guarded(run) },
  };
}

/** The parts of a target's URL; undefined for one that does not parse, which boot reports. */
function describe(url: string): { kind: "dir"; dir: string } | { kind: "s3"; bucket: string; prefix: string } | undefined {
  try {
    const t = parseTargetUrl(url);
    return t.kind === "file" ? { kind: "dir", dir: t.dir } : t;
  } catch {
    return undefined;
  }
}

/** What a backup, its verification and its retention need of a target, on one small object. */
export async function probeTarget(target: BackupTarget, timeoutMs: number): Promise<void> {
  const key = `.space-test-${randomUUID()}`;
  const steps = async () => {
    await target.putText(key, key);
    try {
      if ((await target.getText(key)) !== key) throw new Error("what was written there did not read back");
      if (!(await target.list(key)).some((f) => f.key === key)) throw new Error("what was written there is not listed");
    } catch (e) {
      await target.delete(key).catch(() => {});
      throw e;
    }
    await target.delete(key);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
  });
  try {
    await Promise.race([steps(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The directory as it will be used. It has to exist: a disk that is not mounted would otherwise become a folder on this one. */
async function checkedDir(raw: string, home: string): Promise<string> {
  const dir = expandHome(raw, process.env.HOME ?? homedir());
  if (!dir || !isAbsolute(dir)) throw new SettingsError("give the directory's full path");
  const info = await stat(dir).catch(() => undefined);
  if (!info) throw new SettingsError(`${dir} does not exist; create it, or connect its disk, first`, 422);
  if (!info.isDirectory()) throw new SettingsError(`${dir} is not a directory`, 422);
  const real = await realpath(dir);
  const workspace = await realpath(home);
  if (real === workspace || real.startsWith(workspace + sep)) throw new SettingsError("choose a directory outside the workspace: that is what is backed up");
  return real;
}

async function sameDisk(dir: string, home: string): Promise<boolean> {
  const [a, b] = await Promise.all([dir, home].map((p) => stat(p).catch(() => undefined)));
  return a !== undefined && b !== undefined && a.dev === b.dev;
}

function checkedPrefix(raw: string): string {
  const parts = raw.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === "..")) throw new SettingsError("prefix must be a path inside the bucket");
  return `${parts.join("/")}/`;
}

/** The endpoint without a path: R2's dashboard shows it with the bucket's name at the end. */
function checkedEndpoint(raw: string, bucket: string): string {
  if (!raw) return "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SettingsError("endpoint must be an address such as https://<account>.r2.cloudflarestorage.com");
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new SettingsError("endpoint must be a plain https:// address");
  const path = url.pathname.replace(/\/+$/, "");
  if (path && path !== `/${bucket}`) throw new SettingsError("endpoint must have no path; the folder goes in its own field");
  return url.origin;
}
