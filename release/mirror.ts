/**
 * `bun release/mirror.ts v<version> [--dry-run] [--repo owner/name]`: mirrors one published GitHub
 * Release to Cloudflare R2, for downloads where GitHub is slow (docs/release.md#the-r2-mirror):
 *
 *   https://bucket.ai-space.me/releases/v<version>/<file>   every file of that release, as GitHub has it
 *   https://bucket.ai-space.me/releases/latest/<file>       the Latest release's small metadata files
 *                                                           and installers only (SHA256SUMS, manifest.json,
 *                                                           install.sh, install.ps1); the Cloudflare Worker
 *                                                           in front of bucket.ai-space.me/releases/*
 *                                                           302-redirects stable names (`stable` in
 *                                                           manifest.json) to releases/v<version>/<name>,
 *                                                           so each binary is stored once in R2
 *
 * `.github/workflows/mirror.yml` runs it when a release is published (and by hand); it runs the same
 * on any machine with `gh` and the `aws` CLI. The files come from the release itself (`gh release
 * download`, one at a time, so the runner's disk holds one file at once), and each is uploaded once,
 * to v<version>/, through R2's S3 API (multipart, `--endpoint-url https://<account>.r2.cloudflarestorage.com`);
 * a file already there with the same size is neither downloaded nor sent again. When the tag is the
 * Latest release, latest/ is then updated by copying only the small metadata files and installers
 * inside R2 (SHA256SUMS, manifest.json, install.sh, install.ps1) with `Cache-Control: public, max-age=300`
 * (LATEST_CACHE), so the CDN in front of the bucket serves a replaced one for five minutes at most.
 * Then any leftover files under latest/ (such as big files copied by an older mirror) and every
 * older releases/v<other>/ are deleted: the mirror keeps one version.
 *
 * Environment: R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY (a token for this one
 * bucket), and GH_TOKEN (or a signed-in `gh`). The cache purge of bucket.ai-space.me/releases/ runs
 * only when CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID are set; without them it is left to whoever
 * runs this (today the owner's Mac release job, after this run ends).
 *
 * `--dry-run` prints the plan and changes nothing; it reads the release from GitHub only and, when
 * the R2 variables are set, lists the bucket too (what is already there, what would be deleted).
 */
import { $ } from "bun";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIRROR_HOST, RELEASE_REPO } from "../src/space/release-names.ts";

/** The files copied to latest/ last, in this order, after everything else. */
export const LAST = ["SHA256SUMS", "manifest.json", "install.sh", "install.ps1"];
/** latest/'s objects are replaced by each release: the CDN keeps one five minutes at most. */
export const LATEST_CACHE = "public, max-age=300";

const TYPES: Record<string, string> = {
  ".tar.gz": "application/gzip",
  ".dmg": "application/x-apple-diskimage",
  ".zip": "application/zip",
  ".exe": "application/vnd.microsoft.portable-executable",
  ".AppImage": "application/vnd.appimage",
  ".blockmap": "application/octet-stream",
  ".yml": "text/yaml; charset=utf-8",
  ".json": "application/json",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".ps1": "text/plain; charset=utf-8",
};
/** The Content-Type a file is served with; SHA256SUMS and anything unknown as text. */
export const typeOf = (name: string): string => Object.entries(TYPES).find(([ext]) => name.endsWith(ext))?.[1] ?? "text/plain; charset=utf-8";

/** The release's files in upload and copy order: everything else (sorted), then LAST in its order. */
export function ordered(names: string[]): string[] {
  return [...names.filter((n) => !LAST.includes(n)).sort(), ...LAST.filter((n) => names.includes(n))];
}

export type Copy = { from: string; to: string };

/**
 * What latest/ gets, as copies from releases/<tag>/: only the small metadata files and installers
 * (LAST). The Desktop and Server binaries stay once, under releases/<tag>/, and the Worker in
 * front of bucket.ai-space.me/releases/* 302-redirects `releases/latest/<stable>` using
 * `releases/latest/manifest.json`.
 */
export function latestPlan(names: string[]): Copy[] {
  return LAST.filter((n) => names.includes(n)).map((n) => ({ from: n, to: n }));
}

/** The keys to delete once latest/ is `tag`: latest/ keys it no longer has, and every other version's. */
export function deletions(tag: string, plan: Copy[], keys: string[]): string[] {
  const keep = new Set(plan.map((c) => `releases/latest/${c.to}`));
  return keys.filter((k) => (k.startsWith("releases/latest/") && !keep.has(k)) || (/^releases\/v[^/]+\//.test(k) && !k.startsWith(`releases/${tag}/`)));
}

export const isTag = (tag: string | undefined): tag is string => !!tag && /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(tag);

type Asset = { name: string; size: number };
type Release = { tagName: string; isDraft: boolean; isPrerelease: boolean; assets: Asset[] };

const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), "[mirror]", ...a);

/** The R2 side: the aws CLI against R2's S3 endpoint, with the bucket's own key and nothing from ~/.aws. */
function r2(env: Record<string, string | undefined>) {
  for (const k of ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) if (!env[k]) return undefined;
  const bucket = env.R2_BUCKET!;
  const endpoint = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const awsEnv = {
    ...env,
    AWS_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID!,
    AWS_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY!,
    AWS_DEFAULT_REGION: "auto",
    // R2 does not take the checksums newer aws CLIs send by default.
    AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
    AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
    AWS_CONFIG_FILE: "/dev/null",
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
  };
  const s3 = (args: string[]) => $`aws s3 ${args} --endpoint-url ${endpoint} --no-progress --only-show-errors`.env(awsEnv).quiet().nothrow();
  const s3api = (args: string[]) => $`aws s3api ${args} --endpoint-url ${endpoint}`.env(awsEnv).quiet().nothrow();
  return {
    bucket,
    s3,
    /** Every key under `prefix` with its size (the CLI follows the pages itself). */
    async list(prefix: string): Promise<Map<string, number>> {
      const r = await s3api(["list-objects-v2", "--bucket", bucket, "--prefix", prefix, "--output", "json"]);
      if (r.exitCode !== 0) throw new Error(`listing ${prefix} failed: ${r.stderr.toString().trim()}`);
      const out = r.stdout.toString().trim();
      const rows: { Key: string; Size: number }[] = out ? (JSON.parse(out).Contents ?? []) : [];
      return new Map(rows.map((o) => [o.Key, o.Size]));
    },
    // Not `aws s3 rm`: it rejects --no-progress, exits 252 and removes nothing.
    remove: (key: string) => s3api(["delete-object", "--bucket", bucket, "--key", key]),
  };
}

async function retry(what: string, f: () => Promise<{ exitCode: number; stderr: Buffer }>) {
  for (let i = 0; ; i++) {
    const r = await f();
    if (r.exitCode === 0) return;
    if (i >= 2) throw new Error(`${what} failed: ${r.stderr.toString().trim()}`);
    await Bun.sleep(5000);
  }
}

/** Purges releases/ from Cloudflare's cache, when this run has a token for the zone; says so otherwise. */
async function purge(env: Record<string, string | undefined>): Promise<void> {
  const token = env.CLOUDFLARE_API_TOKEN?.trim();
  const zone = env.CLOUDFLARE_ZONE_ID?.trim();
  if (!token || !zone) {
    log(`cache purge of ${MIRROR_HOST}/releases/ not done here (no CLOUDFLARE_API_TOKEN / CLOUDFLARE_ZONE_ID): latest/ objects carry "${LATEST_CACHE}", so the CDN serves the new ones within five minutes; purge now to be sure`);
    return;
  }
  const r = await fetch(`https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ prefixes: [`${MIRROR_HOST}/releases/`] }),
  }).catch((e: Error) => e);
  log(r instanceof Response && r.ok ? `purged the cache of ${MIRROR_HOST}/releases/` : `cache purge failed (latest/ may be served stale for up to five minutes): ${r instanceof Response ? `HTTP ${r.status} ${await r.text()}` : r.message}`);
}

export async function mirror(tag: string, o: { dryRun?: boolean; repo?: string; env?: Record<string, string | undefined> } = {}): Promise<void> {
  const repo = o.repo ?? RELEASE_REPO;
  const env = o.env ?? process.env;
  const rel = JSON.parse(await $`gh release view ${tag} -R ${repo} --json tagName,isDraft,isPrerelease,assets`.text()) as Release;
  if (rel.isDraft) throw new Error(`${tag} is a draft: only a published release is mirrored`);
  const latest = (await $`gh release view -R ${repo} --json tagName -q .tagName`.text()).trim();
  const isLatest = tag === latest;
  const sizes = new Map(rel.assets.map((a) => [a.name, a.size]));
  const names = ordered(rel.assets.map((a) => a.name));
  const plan = isLatest ? latestPlan(names) : [];
  const store = r2(env);
  if (!store && !o.dryRun) throw new Error("R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY must be set");
  const have = store ? await store.list(`releases/${tag}/`) : undefined;
  const total = [...sizes.values()].reduce((a, b) => a + b, 0);
  log(`${tag}: ${names.length} files, ${(total / 1e9).toFixed(2)} GB${have ? `, ${have.size} already in R2` : ""}; ${isLatest ? "the Latest release" : `not the Latest release (${latest}): latest/ and older versions are left alone`}`);

  if (o.dryRun) {
    console.log(`\nupload to s3://<bucket>/releases/${tag}/ (from the GitHub release, in this order):`);
    for (const n of names) {
      const there = have?.get(`releases/${tag}/${n}`) === sizes.get(n);
      console.log(`  ${n}  ${((sizes.get(n) ?? 0) / 1e6).toFixed(1)} MB  ${typeOf(n)}${there ? "  (already there, skipped)" : ""}`);
    }
    if (!isLatest) return;
    console.log(`\ncopy inside R2 to releases/latest/ (Cache-Control: ${LATEST_CACHE}), metadata and installers only:`);
    for (const c of plan) console.log(`  ${c.to}  ${typeOf(c.to)}`);
    if (store) {
      const gone = deletions(tag, plan, [...(await store.list("releases/latest/")).keys(), ...(await store.list("releases/v")).keys()]);
      console.log(`\ndelete:${gone.length ? "" : " nothing"}`);
      for (const k of gone) console.log(`  ${k}`);
    } else {
      console.log(`\ndelete (R2 not listed: no R2 credentials in this environment):\n  every key under releases/latest/ that is not one of the ${plan.length} above\n  every key under releases/v*/ that is not under releases/${tag}/`);
    }
    console.log(`\nthen: the cache purge of ${MIRROR_HOST}/releases/ (${env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ZONE_ID ? "here" : "not here: no Cloudflare token; the Mac job's"})`);
    return;
  }

  const s = store!;
  const dir = await mkdtemp(join(tmpdir(), "ai-space-mirror-"));
  try {
    for (const n of names) {
      const key = `releases/${tag}/${n}`;
      if (have!.get(key) === sizes.get(n)) continue;
      const t = Date.now();
      await $`gh release download ${tag} -R ${repo} -p ${n} -D ${dir} --clobber`.quiet();
      const file = join(dir, n);
      const size = (await stat(file)).size;
      if (size !== sizes.get(n)) throw new Error(`${n}: downloaded ${size} bytes, the release says ${sizes.get(n)}`);
      await retry(`upload of ${key}`, () => s.s3(["cp", file, `s3://${s.bucket}/${key}`, "--content-type", typeOf(n)]));
      await rm(file, { force: true });
      log(`uploaded ${n} (${(size / 1e6).toFixed(1)} MB, ${Math.round((Date.now() - t) / 1000)} s)`);
    }
    // Every file is there with the release's size before latest/ points at any of them.
    const now = await s.list(`releases/${tag}/`);
    const short = names.filter((n) => now.get(`releases/${tag}/${n}`) !== sizes.get(n));
    if (short.length) throw new Error(`releases/${tag}/ is not complete after the upload: ${short.join(", ")}`);
    log(`https://${MIRROR_HOST}/releases/${tag}/ complete`);
    if (!isLatest) return;
    for (const c of plan) {
      await retry(`copy of ${c.from} to latest/${c.to}`, () =>
        s.s3(["cp", `s3://${s.bucket}/releases/${tag}/${c.from}`, `s3://${s.bucket}/releases/latest/${c.to}`, "--content-type", typeOf(c.to), "--cache-control", LATEST_CACHE, "--metadata-directive", "REPLACE"]),
      );
      log(`latest/${c.to}${c.from === c.to ? "" : ` (${c.from})`}`);
    }
    const gone = deletions(tag, plan, [...(await s.list("releases/latest/")).keys(), ...(await s.list("releases/v")).keys()]);
    for (const key of gone) {
      const r = await s.remove(key);
      log(r.exitCode === 0 ? "removed" : `could not remove (${r.stderr.toString().trim()})`, key);
    }
    await purge(env);
    log(`latest/ is ${tag}: https://${MIRROR_HOST}/releases/latest/`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const tag = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--repo");
  const repo = argv.includes("--repo") ? argv[argv.indexOf("--repo") + 1] : undefined;
  if (!isTag(tag)) {
    console.error("usage: bun release/mirror.ts v<version> [--dry-run] [--repo owner/name]");
    process.exit(2);
  }
  await mirror(tag, { dryRun: argv.includes("--dry-run"), ...(repo ? { repo } : {}) });
}
