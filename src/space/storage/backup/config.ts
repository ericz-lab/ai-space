import type { S3Config } from "../types.ts";

/**
 * Which target the environment names. Read at boot by `loadConfig` and again when Settings → Backups
 * changes it (settings.ts), so both agree on what the same variables mean.
 */

type Env = Record<string, string | undefined>;

/** The value of SPACE_BACKUP_URL that turns backups off, also where SPACE_S3_* would give a default target. */
export const BACKUPS_OFF = "off";

/** An S3 account from `<prefix>ENDPOINT`, `REGION`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY` and `BUCKET`; undefined without both keys. */
export function s3FromEnv(env: Env, prefix: "SPACE_S3_" | "SPACE_BACKUP_S3_"): S3Config | undefined {
  const v = (name: string) => env[`${prefix}${name}`]?.trim() ?? "";
  if (!v("ACCESS_KEY_ID") || !v("SECRET_ACCESS_KEY")) return undefined;
  return {
    accessKeyId: v("ACCESS_KEY_ID"),
    secretAccessKey: v("SECRET_ACCESS_KEY"),
    ...(v("ENDPOINT") ? { endpoint: v("ENDPOINT") } : {}),
    ...(v("REGION") ? { region: v("REGION") } : {}),
    ...(v("BUCKET") ? { bucket: v("BUCKET") } : {}),
  };
}

/** One prefix per machine: several spaces sharing a bucket must not mix their `space/` (and same-named apps') snapshots. */
export const defaultPrefix = (name: string): string => `backups/${name}/`;

/**
 * The target's URL ("" = backups are off) and the account an `s3://` one is opened with: its own
 * (SPACE_BACKUP_S3_*), else the workspace's (SPACE_S3_*), which the apps' blob stores use too.
 */
export function backupConfig(env: Env, name: string): { url: string; s3?: S3Config } {
  const shared = s3FromEnv(env, "SPACE_S3_");
  const s3 = s3FromEnv(env, "SPACE_BACKUP_S3_") ?? shared;
  const set = env.SPACE_BACKUP_URL?.trim() ?? "";
  const url = set.toLowerCase() === BACKUPS_OFF ? "" : set || (shared?.bucket ? `s3://${shared.bucket}/${defaultPrefix(name)}` : "");
  return { url, ...(s3 ? { s3 } : {}) };
}

/** One target told from another: the same bucket name at two providers is two targets. "" while backups are off. */
export const targetId = (c: { url: string; s3?: S3Config }): string => (c.url.startsWith("s3://") ? `${c.s3?.endpoint ?? ""} ${c.url}` : c.url);
