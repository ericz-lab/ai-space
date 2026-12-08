/**
 * `bun run deploy [remote ...] [--ref main] [--dry-run]`: push one commit to this checkout's deploy
 * remotes one after another, the first alone as the canary (docs/install.md#git-push-deploys).
 *
 * The remotes: the arguments, in their order, else the git config key `ai-space.deployRemotes`
 * of this clone (space- or comma-separated, e.g. `git config ai-space.deployRemotes "mac seoul"`).
 * Nothing here names a machine. Each remote is a bare repository whose `post-receive` is
 * deploy/post-receive: it installs, waits for the Server to answer as the new commit, rolls back
 * when it does not, and ends with `ai-space deploy result: ...`. git push ignores a hook's exit
 * status, so that line is what is read, and `git ls-remote` afterwards must show the commit (a
 * rollback moves the remote's main back). `ai-space.<remote>.healthUrl`, when set, is checked from
 * here as well: a `/healthz` URL this machine reaches without credentials (a LAN or mesh address)
 * whose `commit` must become the pushed one.
 *
 * `bun run check` runs once, here, with a temporary HOME, before the first push; the pushes carry
 * AI_SPACE_CHECKED_COMMIT so the pre-push hook (.githooks/pre-push) does not run it again per
 * remote. The commit must be the checked-out HEAD with no changes to tracked files, so the check
 * covered what is pushed. The first failure stops the run; every remote's commit is printed.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type RemoteStatus = "ok" | "unchanged" | "failed" | "skipped" | "planned";
export type RemoteResult = { remote: string; status: RemoteStatus; before?: string; after?: string; detail: string };

export type DeployOptions = {
  /** The checkout to deploy from. */
  cwd: string;
  /** Remotes in order; empty or absent: `ai-space.deployRemotes`. */
  remotes?: string[];
  /** The local branch or commit to deploy (default `main`). */
  ref?: string;
  dryRun?: boolean;
  /** The check run once before the first push (default `bun run check`, under a temporary HOME). */
  check?: string[];
  /** The environment for git and the check (default `process.env`). */
  env?: Record<string, string | undefined>;
  /** Progress and the summary. */
  out?: (line: string) => void;
  /** The pushes' own output, passed through as it comes. */
  passthrough?: (chunk: string) => void;
  /** How long the independent health check waits for the new commit (default 60 s). */
  healthWaitMs?: number;
  healthIntervalMs?: number;
  /** How long one push, its remote install and health wait included, may take (default 30 min). */
  pushTimeoutMs?: number;
};

export type DeployRun = { code: number; commit?: string; results: RemoteResult[] };

type Ran = { code: number; out: string; err: string };

const RESULT_RE = /ai-space deploy result: (\S+) commit=(\S+) running=(\S+)/g;
const LEGACY_OK = "ai-space core: installed, answering";
const short = (sha?: string) => (sha ? sha.slice(0, 12) : "-");

export async function deploy(o: DeployOptions): Promise<DeployRun> {
  const out = o.out ?? ((l: string) => console.log(l));
  const passthrough = o.passthrough ?? ((c: string) => process.stderr.write(c));
  // Variables a git hook sets (GIT_DIR and friends) would point every command below at another repository.
  const env: Record<string, string | undefined> = { ...(o.env ?? process.env) };
  for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX|QUARANTINE_PATH)$/.test(k)) delete env[k];
  // `limitMs`: a command still running then (a remote hook that never ends, or a process it left
  // holding the push's output open) is killed and reported with what it printed, never waited on forever.
  const run = async (cmd: string[], extra: Record<string, string | undefined> = {}, onChunk?: (c: string) => void, limitMs?: number): Promise<Ran> => {
    const p = Bun.spawn(cmd, { cwd: o.cwd, env: { ...env, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const text = { out: "", err: "" };
    const read = async (s: ReadableStream<Uint8Array>, key: "out" | "err") => {
      const dec = new TextDecoder();
      const reader = s.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const t = dec.decode(value, { stream: true });
        text[key] += t;
        onChunk?.(t);
      }
    };
    const all = Promise.all([read(p.stdout, "out"), read(p.stderr, "err"), p.exited]).then(() => true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = limitMs === undefined ? new Promise<boolean>(() => {}) : new Promise<boolean>((r) => { timer = setTimeout(() => r(false), limitMs); });
    const finished = await Promise.race([all, late]);
    clearTimeout(timer);
    if (!finished) {
      p.kill("SIGKILL");
      return { code: 124, out: text.out, err: `${text.err}\n${cmd.join(" ")} did not finish within ${Math.round(limitMs! / 1000)}s` };
    }
    return { code: p.exitCode ?? -1, ...text };
  };
  const git = (...args: string[]) => run(["git", ...args]);
  const fail = (line: string, results: RemoteResult[] = [], commit?: string): DeployRun => { out(`deploy: ${line}`); return { code: 1, commit, results }; };

  // The remotes, in order.
  let remotes = (o.remotes ?? []).filter(Boolean);
  if (remotes.length === 0) {
    const cfg = await git("config", "--get-all", "ai-space.deployRemotes");
    remotes = cfg.out.split(/[\s,]+/).filter(Boolean);
  }
  remotes = [...new Set(remotes)];
  if (remotes.length === 0) return fail("no deploy remotes: name them (bun run deploy <remote> ...) or set them once for this clone: git config ai-space.deployRemotes \"<first> <second> ...\" (the first is the canary)");
  for (const r of remotes) if ((await git("remote", "get-url", r)).code !== 0) return fail(`${r} is not a remote of this checkout (git remote -v)`);

  const ref = o.ref ?? "main";
  const rev = await git("rev-parse", "--verify", "-q", `${ref}^{commit}`);
  if (rev.code !== 0) return fail(`${ref} is not a commit here`);
  const commit = rev.out.trim();

  const remoteMain = async (r: string): Promise<string | undefined> => {
    const ls = await git("ls-remote", r, "refs/heads/main");
    return ls.code === 0 ? ls.out.split(/\s/)[0] || "" : undefined;
  };
  const healthUrl = async (r: string) => (await git("config", "--get", `ai-space.${r}.healthUrl`)).out.trim() || undefined;

  const results: RemoteResult[] = [];
  for (const r of remotes) {
    const before = await remoteMain(r);
    results.push({ remote: r, status: "planned", before, detail: before === undefined ? "unreachable" : before === commit ? "already there" : "push" });
  }

  out(`deploy ${short(commit)} (${ref}) to ${remotes.length} remote${remotes.length === 1 ? "" : "s"}, one at a time; ${remotes[0]} first, alone, as the canary`);
  if (o.dryRun) {
    for (const [i, x] of results.entries()) {
      const url = await healthUrl(x.remote);
      out(`  ${i + 1}. ${x.remote}${i === 0 ? " (canary)" : ""}: main is ${x.before === undefined ? "unknown (unreachable)" : x.before ? short(x.before) : "absent"} -> ${x.detail}${url ? `, then ${url}` : ""}`);
    }
    out(`  check: ${(o.check ?? ["bun", "run", "check"]).join(" ")} once, before the first push; each push is then judged by its hook's result line and git ls-remote`);
    out("  (dry run: nothing checked, nothing pushed)");
    return { code: 0, commit, results };
  }

  // The check, once: of the checked-out tree, which must be the commit being pushed.
  const head = (await git("rev-parse", "HEAD")).out.trim();
  if (head !== commit) return fail(`${ref} (${short(commit)}) is not checked out here (HEAD is ${short(head)}); the check runs on the working tree, so check out ${ref} first`, results, commit);
  const dirty = (await git("status", "--porcelain", "--untracked-files=no")).out.trim();
  if (dirty) return fail(`tracked files have changes; the check would not cover what is pushed:\n${dirty}`, results, commit);
  const checkHome = mkdtempSync(join(tmpdir(), "ai-space-deploy-check-"));
  try {
    const cmd = o.check ?? ["bun", "run", "check"];
    out(`check: ${cmd.join(" ")} (HOME=${checkHome})`);
    const c = await run(cmd, { HOME: checkHome }, passthrough);
    if (c.code !== 0) return fail(`the check failed (exit ${c.code}); nothing was pushed`, results, commit);
  } finally {
    rmSync(checkHome, { recursive: true, force: true });
  }

  const waitHealth = async (url: string): Promise<string> => {
    const deadline = Date.now() + (o.healthWaitMs ?? 60_000);
    let seen = "no answer";
    for (;;) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { "cache-control": "no-store" } });
        const body = (await res.json().catch(() => ({}))) as { commit?: unknown };
        seen = res.ok ? (typeof body.commit === "string" ? body.commit : "an answer without a commit") : `HTTP ${res.status}`;
        if (res.ok && body.commit === commit) return "";
      } catch (e) {
        seen = e instanceof Error ? e.message : String(e);
      }
      if (Date.now() >= deadline) return `${url} did not answer as ${short(commit)} (last: ${seen.length === 40 ? short(seen) : seen})`;
      await Bun.sleep(o.healthIntervalMs ?? 2000);
    }
  };

  let failedAt = -1;
  for (const [i, x] of results.entries()) {
    const url = await healthUrl(x.remote);
    if (x.before === commit) {
      const problem = url ? await waitHealth(url) : "";
      Object.assign(x, problem ? { status: "failed", after: x.before, detail: `already at the commit, but ${problem}` } : { status: "unchanged", after: x.before, detail: url ? "already there; healthUrl answers as it" : "already there; not pushed again" });
      out(`${x.remote}: ${x.detail}`);
      if (problem) { failedAt = i; break; }
      continue;
    }
    out(`${x.remote}${i === 0 ? " (canary)" : ""}: pushing ${short(commit)}`);
    const push = await run(["git", "push", x.remote, `${commit}:refs/heads/main`], { AI_SPACE_CHECKED_COMMIT: commit }, passthrough, o.pushTimeoutMs ?? 30 * 60_000);
    const text = push.out + push.err;
    const result = [...text.matchAll(RESULT_RE)].at(-1);
    x.after = await remoteMain(x.remote);
    const problems: string[] = [];
    let note = "";
    if (push.code === 124) problems.push(`git push did not finish within ${Math.round((o.pushTimeoutMs ?? 30 * 60_000) / 1000)}s and was stopped; the machine may still be deploying`);
    else if (push.code !== 0) problems.push(`git push exited ${push.code}`);
    else if (result) {
      if (result[1] !== "ok") problems.push(`its hook reported ${result[1]} (running: ${short(result[3])})`);
    } else if (text.includes(LEGACY_OK)) note = " (an older hook, which installed the new one for the next deploy: no commit check this time)";
    else problems.push("its hook reported no result (is its post-receive ai-space's deploy/post-receive?)");
    if (push.code === 0 && x.after !== commit) problems.push(`its main is ${x.after === undefined ? "unreadable" : short(x.after)}, not ${short(commit)}`);
    if (problems.length === 0 && url) { const p = await waitHealth(url); if (p) problems.push(p); }
    if (problems.length) {
      Object.assign(x, { status: "failed", detail: problems.join("; ") });
      out(`${x.remote}: FAILED: ${x.detail}`);
      failedAt = i;
      break;
    }
    Object.assign(x, { status: "ok", detail: `deployed and healthy${url ? ", healthUrl agrees" : ""}${note}` });
    out(`${x.remote}: ${x.detail}`);
  }
  if (failedAt >= 0) for (const x of results.slice(failedAt + 1)) Object.assign(x, { status: "skipped", after: x.before, detail: "not pushed: an earlier remote failed" });

  out("");
  out("which machine runs which commit (main on each remote, which its hook keeps at the running commit):");
  const w = Math.max(...results.map((x) => x.remote.length));
  for (const x of results) out(`  ${x.remote.padEnd(w)}  ${short(x.after ?? x.before).padEnd(12)}  ${x.status.padEnd(9)} ${x.detail}`);
  return { code: failedAt >= 0 ? 1 : 0, commit, results };
}

const USAGE = "usage: bun run deploy [remote ...] [--ref <branch>] [--dry-run]\n  remotes default to: git config ai-space.deployRemotes \"<canary> <next> ...\"";

if (import.meta.main) {
  const args = process.argv.slice(2);
  const remotes: string[] = [];
  let ref: string | undefined;
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--dry-run" || a === "-n") dryRun = true;
    else if (a === "--ref") ref = args[++i];
    else if (a === "-h" || a === "--help") { console.log(USAGE); process.exit(0); }
    else if (a.startsWith("-")) { console.error(`unknown option ${a}\n${USAGE}`); process.exit(2); }
    else remotes.push(a);
  }
  const r = await deploy({ cwd: process.cwd(), remotes, ref, dryRun });
  process.exit(r.code);
}
