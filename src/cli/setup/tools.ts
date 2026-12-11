import { homedir } from "node:os";
import type { SetupDeps } from "./setup.ts";

// The host tools `space setup` checks: the basic install's here, an extension's in extensions.ts.

/** `optional`: a failure is shown with its hint but not counted as missing. */
export type Check = { name: string; ok: boolean; detail: string; hint?: string; optional?: boolean };

/**
 * What the basic install needs: bun, one AI runtime that answers, and a user service manager when
 * the space runs the apps' services. Nothing here needs an account other than the runtime's, a
 * domain, or a network service. git is shown but optional: only developer work needs it (installing
 * an app from its source, `space app new`, the Fix Engineer), and a release install runs without it.
 */
export async function checkBasicTools(d: SetupDeps): Promise<Check[]> {
  const checks: Check[] = [];
  const bun = await d.run(["bun", "--version"]);
  checks.push({ name: "bun", ok: bun.code === 0, detail: bun.stdout.trim(), hint: "curl -fsSL https://bun.sh/install | bash" });
  const git = await d.run(["git", "--version"]);
  const gitHint = "optional: apps from source, space app new and the Fix Engineer need it";
  checks.push({ name: "git", ok: git.code === 0, detail: git.code === 0 ? git.stdout.trim() : "not installed", hint: `apt-get install git (${gitHint})`, optional: true });
  if (git.code === 0) {
    const gitUser = await d.run(["git", "config", "--global", "user.email"]);
    checks.push({
      name: "git identity",
      ok: gitUser.code === 0 && gitUser.stdout.trim() !== "",
      detail: gitUser.stdout.trim(),
      hint: `git config --global user.name "…" && git config --global user.email "…" (${gitHint})`,
      optional: true,
    });
  }

  // One runtime is enough: each is shown, and only "none answers" counts as missing.
  const runtimes: Check[] = [];
  const claudeBin = (d.env.SPACE_CHAT_BIN?.trim().split(/\s+/)[0] ?? "") || "claude";
  if (await d.which(claudeBin)) {
    const v = await d.run([claudeBin, "--version"]);
    const smoke = await d.run([claudeBin, "-p", "Reply with the single word ok", "--output-format", "json", "--model", "haiku"], { timeoutMs: 90_000 });
    const loggedIn = smoke.code === 0 && /"result"/.test(smoke.stdout);
    runtimes.push({
      name: "claude",
      ok: loggedIn,
      detail: loggedIn ? v.stdout.trim() : (smoke.stderr || smoke.stdout).trim().split("\n").slice(-1)[0] ?? "",
      hint: "run `claude` once and /login (or put ANTHROPIC_API_KEY in the workspace .env)",
      optional: true,
    });
  }
  if (await d.which("codex")) {
    const status = await d.run(["codex", "login", "status"], { timeoutMs: 30_000 });
    const loggedIn = status.code === 0;
    runtimes.push({ name: "codex", ok: loggedIn, detail: (status.stdout || status.stderr).trim().split("\n")[0] ?? "", hint: "codex login", optional: true });
  }
  if (await d.which("dsh")) {
    // DeepSeek Harness: a key in its home, or its signed-in account (docs/runtimes.md#preparing-a-deepseek-harness).
    const home = d.env.DSH_HOME?.trim() || `${d.env.HOME || homedir()}/.dsh`;
    const key = await d.run(["sh", "-c", 'test -s "$1/.credentials.yaml" || grep -qs "^DEEPSEEK_API_KEY=." "$1/.env"', "sh", home]);
    runtimes.push({ name: "dsh", ok: key.code === 0, detail: key.code === 0 ? "key or account in the harness home" : "no DeepSeek key or account", hint: "put DEEPSEEK_API_KEY in ~/.dsh/.env, or sign in to the DeepSeek Harness app", optional: true });
  }
  if (await d.which("agy")) {
    const status = await d.run(["agy", "models"], { timeoutMs: 30_000 });
    const loggedIn = status.code === 0;
    const detail = loggedIn
      ? ((await d.run(["agy", "--version"])).stdout.trim() || "signed in")
      : `${status.stdout}\n${status.stderr}`.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !/^Fetching available models\b/i.test(l)) ?? "not signed in";
    runtimes.push({ name: "agy", ok: loggedIn, detail, hint: "run `agy` once to sign in", optional: true });
  }
  checks.push(...runtimes);
  if (!runtimes.some((r) => r.ok)) {
    checks.push({
      name: "AI runtime",
      ok: false,
      detail: runtimes.length ? "none logged in" : "no claude, codex, dsh or agy on PATH",
      hint: "install and log in to one: curl -fsSL https://claude.ai/install.sh | bash, or Codex, or DeepSeek Harness, or Antigravity CLI (docs/runtimes.md)",
    });
  }

  // Service supervision (docs/supervision.md) needs a user manager: systemd's outliving the login session, or launchd's GUI domain.
  const sd = await userSystemd(d);
  if (sd) checks.push({ name: "systemd user", ok: sd.ok, detail: sd.detail, hint: `sudo loginctl enable-linger ${d.env.USER ?? "$USER"} (SPACE_SUPERVISOR=space needs it; docs/supervision.md)` });
  const ld = sd ? undefined : await userLaunchd(d);
  if (ld) checks.push({ name: "launchd", ok: ld.ok, detail: ld.detail, hint: "log in on the Mac (automatic login keeps a session after a reboot); SPACE_SUPERVISOR=space needs it (docs/supervision.md#macos)" });
  return checks;
}

/**
 * Whether this machine can run `SPACE_SUPERVISOR=space`: a systemd user manager that answers and
 * lingering on, so the units keep running with nobody logged in. Undefined without systemd at all.
 */
export async function userSystemd(d: SetupDeps): Promise<{ ok: boolean; detail: string } | undefined> {
  if (!(await d.which("systemctl"))) return undefined;
  const manager = await d.run(["systemctl", "--user", "is-system-running"]);
  if (!/^(running|degraded|starting|initializing|maintenance)/.test(manager.stdout.trim())) return { ok: false, detail: "no user manager answers (systemctl --user)" };
  const linger = await d.run(["loginctl", "show-user", d.env.USER ?? "", "-p", "Linger"]);
  if (linger.stdout.trim() !== "Linger=yes") return { ok: false, detail: "user manager up, lingering off: units stop at logout" };
  return { ok: true, detail: "user manager, lingering on" };
}

/**
 * Whether this Mac can run `SPACE_SUPERVISOR=space`: a launchd GUI domain for the user, where the
 * space's LaunchAgents load now and at every login. Undefined without launchd at all.
 */
export async function userLaunchd(d: SetupDeps): Promise<{ ok: boolean; detail: string } | undefined> {
  if (!(await d.which("launchctl"))) return undefined;
  const r = await d.run(["launchctl", "print", `gui/${process.getuid?.() ?? 0}`]);
  if (r.code !== 0) return { ok: false, detail: "no GUI session for this user (launchctl print gui/<uid>)" };
  return { ok: true, detail: "GUI session: LaunchAgents load now and at login" };
}
