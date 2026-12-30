import { parseWhoami } from "./cloudflare.ts";
import type { SetupDeps } from "./setup.ts";
import type { Check } from "./tools.ts";

/**
 * What a space can do beyond the basic install, each added on its own, after it and in any order
 * (`space setup <extension>`). None is needed to install, start or use a space on loopback.
 */
export const EXTENSIONS = ["github", "ingress", "backup", "notifications", "peers"] as const;
export type Extension = (typeof EXTENSIONS)[number];

export const EXTENSION_TITLES: Record<Extension, string> = {
  github: "GitHub: new apps get a repository under your account (gh)",
  ingress: "A domain of your own: the panel and apps on it, through a tunnel and an access layer (e.g. Cloudflare). Not needed to connect a phone or another computer: space remote pair",
  backup: "Backups: daily snapshots to an S3-compatible bucket (e.g. Cloudflare R2) or a directory",
  notifications: "Notifications: a chat channel for task failures and app messages",
  peers: "Peers: one panel over several machines",
};

/** `off`: not turned on; `on`: turned on and its tools pass; `incomplete`: turned on, something missing. */
export type ExtensionState = "off" | "on" | "incomplete";
export type ExtensionReport = { state: ExtensionState; checks: Check[] };

/**
 * Where the tunnel's connector runs: the user unit of install.md, a system unit from
 * `cloudflared service install`, or any running cloudflared (a LaunchAgent on a Mac).
 */
async function tunnelRunning(d: SetupDeps): Promise<string | undefined> {
  if (!(await d.which("cloudflared"))) return undefined;
  if ((await d.run(["systemctl", "--user", "is-active", "cloudflared"])).stdout.trim() === "active") return "tunnel user unit active";
  if ((await d.run(["systemctl", "is-active", "cloudflared"])).stdout.trim() === "active") return "tunnel system unit active";
  if ((await d.run(["pgrep", "-x", "cloudflared"])).code === 0) return "cloudflared running";
  return undefined;
}

/** Whether the values in force turn an extension on (a running tunnel counts as outside access; an installed binary does not). */
export async function extensionEnabled(d: SetupDeps, ext: Extension, env: Record<string, string | undefined>): Promise<boolean> {
  const v = (k: string) => env[k]?.trim() ?? "";
  switch (ext) {
    case "github":
      return Boolean(v("SPACE_GITHUB_OWNER"));
    case "ingress":
      return Boolean(v("SPACE_PANEL_HOST") || v("SPACE_DOMAIN") || v("SPACE_ROUTER") === "caddy" || (await tunnelRunning(d)));
    case "backup":
      return v("SPACE_BACKUP_URL").toLowerCase() !== "off" && Boolean(v("SPACE_BACKUP_URL") || (v("SPACE_S3_ACCESS_KEY_ID") && v("SPACE_S3_SECRET_ACCESS_KEY") && v("SPACE_S3_BUCKET")));
    case "notifications":
      return Boolean(v("SPACE_NOTIFY_DEFAULT"));
    case "peers":
      return Boolean(v("SPACE_HUB_TOKEN") || Object.keys(env).some((k) => /^SPACE_PEER_[A-Z0-9_]+$/.test(k) && !/_(TOKEN|HEADERS|REFRESH)$/.test(k) && v(k)));
  }
}

/** The tools an extension needs; asked only for an extension that is on. */
export async function checkExtensionTools(d: SetupDeps, ext: Extension, env: Record<string, string | undefined>): Promise<Check[]> {
  const checks: Check[] = [];
  if (ext === "github") {
    if (await d.which("gh")) {
      const gh = await d.run(["gh", "auth", "status"]);
      checks.push({ name: "gh", ok: gh.code === 0, detail: gh.code === 0 ? "logged in" : "not logged in", hint: "gh auth login --web && gh auth setup-git" });
    } else {
      checks.push({ name: "gh", ok: false, detail: "not on PATH", hint: "install GitHub CLI (https://cli.github.com), then gh auth login --web && gh auth setup-git" });
    }
  }
  if (ext === "ingress") {
    if (await d.which("cloudflared")) {
      const running = await tunnelRunning(d);
      checks.push({ name: "cloudflared", ok: Boolean(running), detail: running ?? "installed, not running", hint: "see docs/install.md (outside access)" });
    } else {
      checks.push({ name: "cloudflared", ok: false, detail: "not on PATH", hint: "see docs/install.md (outside access)" });
    }
    // cf makes the Cloudflare changes (docs/cloudflare.md); optional, since any machine with the login can run them.
    if (await d.which("cf")) {
      const who = parseWhoami((await d.run(["cf", "auth", "whoami"], { timeoutMs: 30_000 })).stdout);
      checks.push({ name: "cf", ok: who.ok, detail: who.detail, hint: "cf auth login (or CLOUDFLARE_API_TOKEN); optional", optional: true });
    } else {
      checks.push({ name: "cf", ok: false, detail: "not on PATH", hint: "bun add -g cf (Node 22+; optional: Cloudflare changes, docs/cloudflare.md)", optional: true });
    }
    // The router (docs/router.md): checked when it is on, or when caddy is there anyway.
    const caddy = await d.which("caddy");
    if (env.SPACE_ROUTER?.trim() === "caddy" || caddy) {
      const hint = "see docs/install.md (wildcard and router)";
      if (!caddy) checks.push({ name: "caddy", ok: false, detail: "not on PATH", hint });
      else if (!(await d.which("systemctl"))) checks.push({ name: "caddy", ok: true, detail: "installed (no systemd here; keep it running with a LaunchAgent)", hint });
      else {
        const unit = await d.run(["systemctl", "--user", "is-active", "caddy"]);
        const active = unit.stdout.trim() === "active";
        checks.push({ name: "caddy", ok: active, detail: active ? "router unit active" : "installed, user unit not active", hint });
      }
    }
  }
  if (ext === "backup") {
    for (const tool of ["tar", "zstd"]) {
      const found = await d.which(tool);
      checks.push({ name: tool, ok: Boolean(found), detail: found ?? "not on PATH", hint: `apt-get install ${tool} (backups archive with it; see docs/backup.md)` });
    }
  }
  return checks;
}

export async function extensionReport(d: SetupDeps, ext: Extension, env: Record<string, string | undefined>): Promise<ExtensionReport> {
  if (!(await extensionEnabled(d, ext, env))) return { state: "off", checks: [] };
  const checks = await checkExtensionTools(d, ext, env);
  return { state: checks.every((c) => c.ok || c.optional) ? "on" : "incomplete", checks };
}

/** Parse the extensions picked at the prompt: names separated by commas or spaces; undefined when one is unknown. */
export function parseExtensionList(raw: string): Extension[] | undefined {
  const names = raw.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (names.some((n) => !(EXTENSIONS as readonly string[]).includes(n))) return undefined;
  return EXTENSIONS.filter((e) => names.includes(e));
}
