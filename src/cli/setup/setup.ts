import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { cfCommands, renderCfScript } from "./cloudflare.ts";
import { EXTENSIONS, EXTENSION_TITLES, type Extension, type ExtensionState, checkExtensionTools, extensionEnabled, extensionReport, parseExtensionList } from "./extensions.ts";
import { type Check, checkBasicTools, userLaunchd, userSystemd } from "./tools.ts";
import { SETUP_HEADER, editEnvFile, isSecretKey, mask, setEnvText } from "../../space/env-file.ts";
import { SPACE_APP } from "../../space/space-app.ts";
import { TRANSPORTS, parseChannelUrl } from "../../space/notify/index.ts";
import { CHANNEL_FORMS, FORM_KINDS } from "../../space/notify/forms.ts";
import type { Channel, ChannelKind } from "../../space/notify/types.ts";
import { PEER_NAME_RE } from "../../space/peers/config.ts";
import { DEFAULT_PORT, portOf } from "../../space/port.ts";
import { array, decodeValue, lenient, number, object, string, unknown } from "../../space/decode.ts";
import type { Workspace } from "../../space/workspace.ts";

/**
 * `bun src/index.ts setup`: the interactive first-install walk-through.
 *
 * The basic install first: the tools it needs (bun, one AI runtime, a user service manager; git
 * only for developer work), the core values and who runs the apps' services. Then the optional extensions
 * (github, ingress, backup, notifications, peers), each only when picked, or on its own as
 * `setup <extension>`; an extension's tools are checked only when it is on, so a machine
 * with no GitHub, Cloudflare, domain or bucket completes the basic install. Verifies what
 * can be verified from the machine (a test message, one S3 list call), writes
 * `<workspace>/.env` keeping every line it does not touch, and ends with the state of the
 * basic install and of each extension. Re-runnable: existing values are the defaults.
 * The full procedure is in docs/install.md.
 *
 * Every side effect goes through `SetupDeps`, so the flow runs unchanged
 * under a scripted terminal in tests.
 */

export type AskOptions = {
  /** Shown in brackets and returned on an empty answer. */
  default?: string;
  /** Mask the current value in the prompt (the default is still used). */
  secret?: boolean;
  /** Accepted answers; asked again otherwise. */
  choices?: readonly string[];
};

export type SetupIO = {
  ask(question: string, opts?: AskOptions): Promise<string>;
  confirm(question: string, def: boolean): Promise<boolean>;
  say(line?: string): void;
};

export type RunResult = { code: number; stdout: string; stderr: string };

export type SetupDeps = {
  io: SetupIO;
  ws: Workspace;
  /** Values in force now: the process environment with `.env` loaded. */
  env: Record<string, string | undefined>;
  /** Resolve a command on PATH; undefined when absent. */
  which(cmd: string): Promise<string | undefined>;
  /** Run a command and capture it; never throws (a missing binary is a non-zero code). */
  run(cmd: string[], opts?: { timeoutMs?: number }): Promise<RunResult>;
  /** One `list` call against a bucket with the given credentials; throws on failure. */
  probeS3(t: { endpoint: string; region: string; accessKeyId: string; secretAccessKey: string; bucket: string }): Promise<void>;
  /** Send one message through a channel; throws on failure. */
  sendTest(channel: Channel, name: string): Promise<void>;
  fetch: typeof fetch;
  randomToken(): string;
  hostname(): string;
  /** ai-space's own background service on this machine (src/space/services/server.ts): whether it is installed, how to restart it, where its log is. */
  service(): Promise<{ installed: boolean; restart(): Promise<void>; logs: string }>;
};

export type SetupOutcome = {
  /** Keys written, in order; secrets included (the caller masks when printing). */
  written: string[];
  /** Basic-install checks that did not pass (empty for `setup <extension>`). */
  missing: string[];
  /** The state of each extension reported at the end. */
  extensions: Partial<Record<Extension, ExtensionState>>;
  restarted: boolean;
};

/* ------------------------------------------------------------------------ */
/* The walk-through                                                         */
/* ------------------------------------------------------------------------ */

export type SetupOptions = {
  /** Configure this extension only (`space setup <extension>`); the basic questions are skipped. */
  only?: Extension;
};

/** What a section needs: ask, record a change, read the value in force. */
type Section = {
  d: SetupDeps;
  set(k: string, v: string): void;
  current(k: string): string;
  /** The values in force with this run's changes on top. */
  merged(): Record<string, string | undefined>;
};

function sayChecks(io: SetupIO, checks: Check[]): void {
  for (const c of checks) io.say(`  ${c.ok ? "ok  " : "--  "} ${c.name.padEnd(13)} ${c.detail}${c.ok || !c.hint ? "" : `  →  ${c.hint}`}`);
}

export async function runSetup(d: SetupDeps, opts: SetupOptions = {}): Promise<SetupOutcome> {
  const { io } = d;
  const updates: Record<string, string> = {};
  const set = (k: string, v: string) => {
    if ((d.env[k] ?? "") !== v) updates[k] = v;
    else delete updates[k];
  };
  const current = (k: string) => (k in updates ? updates[k]! : (d.env[k]?.trim() ?? ""));
  const sec: Section = { d, set, current, merged: () => ({ ...d.env, ...updates }) };

  io.say(opts.only ? `ai-space setup ${opts.only}` : "ai-space setup");
  io.say(`workspace ${d.ws.home}`);
  io.say(`config    ${d.ws.envFile}`);
  io.say("Enter keeps the value in brackets. Nothing is written before the summary at the end.");
  io.say();

  const missing: string[] = [];
  let selected: Extension[];
  if (opts.only) {
    selected = [opts.only];
  } else {
    /* 1. tools */
    io.say("[1/3] Tools");
    const checks = await checkBasicTools(d);
    sayChecks(io, checks);
    for (const c of checks) if (!c.ok && !c.optional) missing.push(c.name);
    io.say();

    /* 2. core */
    io.say("[2/3] Core");
    set("SPACE_HOST", await io.ask("Bind address (keep loopback; other devices come in through space remote or a tunnel)", { default: current("SPACE_HOST") || "127.0.0.1" }));
    set("SPACE_PORT", await askNumber(io, "Port", current("SPACE_PORT") || String(DEFAULT_PORT)));
    const token = current("SPACE_API_TOKEN");
    if (token) {
      io.say(`  SPACE_API_TOKEN is set (${mask(token)}); kept.`);
    } else {
      const t = d.randomToken();
      io.say("  SPACE_API_TOKEN protects the mutating API routes; generated:");
      io.say(`  ${t}`);
      set("SPACE_API_TOKEN", t);
    }
    set("SPACE_MAX_CONCURRENCY", await askNumber(io, "Task runs at the same time (agent tasks hold a slot for minutes)", current("SPACE_MAX_CONCURRENCY") || "4"));
    set("SPACE_CHAT_MODEL", await io.ask("Default chat model", { default: current("SPACE_CHAT_MODEL") || "sonnet" }));
    set("SPACE_NAME", await io.ask("Name of this space (shown in the panel and to other machines)", { default: current("SPACE_NAME") || d.hostname() }));
    io.say();

    /* 3. services */
    io.say("[3/3] Services (docs/supervision.md)");
    await sectionServices(sec);
    io.say();

    /* extensions */
    io.say("Optional extensions (each one later with: space setup <name>)");
    for (const ext of EXTENSIONS) {
      const on = await extensionEnabled(d, ext, sec.merged());
      io.say(`  ${on ? "on " : "off"}  ${ext.padEnd(13)} ${EXTENSION_TITLES[ext]}`);
    }
    for (;;) {
      const picked = parseExtensionList(await io.ask(`Configure any now? (${EXTENSIONS.join(", ")}; Enter for none)`, { default: "" }));
      if (picked) {
        selected = picked;
        break;
      }
      io.say(`  names from: ${EXTENSIONS.join(", ")}`);
    }
    io.say();
  }

  for (const ext of selected) {
    io.say(`[${ext}] ${EXTENSION_TITLES[ext]}`);
    await SECTIONS[ext](sec);
    io.say();
  }

  /* summary and write */
  const keys = Object.keys(updates);
  if (!keys.length) {
    io.say("Nothing changed.");
  } else {
    io.say(`Changes to ${d.ws.envFile}:`);
    for (const k of keys) io.say(`  ${k}=${isSecretKey(k) ? mask(updates[k]!) : updates[k]}`);
    if (await io.confirm("Write them?", true)) {
      editEnvFile(d.ws.envFile, (text) => setEnvText(text, updates, { header: SETUP_HEADER, uncomment: true }), { create: true, mode: 0o600 });
      io.say("  written.");
    } else {
      io.say("  not written.");
      keys.length = 0;
      for (const k of Object.keys(updates)) delete updates[k];
    }
  }
  io.say();

  /* restart */
  let restarted = false;
  const service = await d.service();
  if (keys.length && service.installed) {
    if (await io.confirm("Restart the ai-space unit now?", true)) {
      const failed = await service.restart().then(() => undefined, (e: Error) => e.message);
      restarted = failed === undefined;
      io.say(restarted ? `  restarted; ${service.logs}` : `  restart failed: ${failed}`);
    }
  } else if (!service.installed) {
    io.say("The ai-space unit is not installed yet: bash deploy/install.sh");
  }

  /* where things stand */
  const env = sec.merged();
  const extensions: Partial<Record<Extension, ExtensionState>> = {};
  io.say();
  if (!opts.only) io.say(missing.length ? `Basic install: missing ${missing.join(", ")} (hints above).` : "Basic install: ready.");
  io.say("Extensions:");
  for (const ext of opts.only ? [opts.only] : EXTENSIONS) {
    const r = await extensionReport(d, ext, env);
    extensions[ext] = r.state;
    io.say(`  ${ext.padEnd(13)} ${r.state}`);
    if (r.state === "incomplete") sayChecks(io, r.checks.filter((c) => !c.ok && !c.optional).map((c) => ({ ...c, name: `  ${c.name}` })));
  }
  io.say();
  if (extensions.ingress === "off") {
    sayLocalAccess(io, env);
  } else if (extensions.ingress !== undefined) {
    const r = await checkExtensionTools(d, "ingress", env);
    if (r.find((c) => c.name === "cloudflared")?.ok) io.say("The tunnel is up. Later Cloudflare changes (a hostname, Access, a bucket) go through cf: docs/cloudflare.md");
    else await sayEdgePlan(d, env);
  }
  return { written: keys, missing, extensions, restarted };
}

/** Without outside access: how to open the panel and the apps from another machine. */
function sayLocalAccess(io: SetupIO, env: Record<string, string | undefined>): void {
  const port = portOf(env);
  io.say(`The panel is on http://127.0.0.1:${port}, on this machine only.`);
  io.say("To open it on a phone or another computer, from anywhere, with no account and no domain (docs/remote.md):");
  io.say("  space remote pair");
  io.say("Over SSH, from a computer that can reach this one:");
  io.say(`  ssh -L ${port}:127.0.0.1:${port} <this host>     then open http://127.0.0.1:${port}`);
  io.say("  An app with its own port needs that port forwarded the same way (-L <port>:127.0.0.1:<port>);");
  io.say("  a packaged app opens through the gateway port (SPACE_PACKAGE_PORT) when it is on.");
  io.say("On a domain of your own, through a tunnel: space setup ingress");
}

/* ------------------------------------------------------------------------ */
/* Sections                                                                 */
/* ------------------------------------------------------------------------ */

async function sectionServices({ d, set, current }: Section): Promise<void> {
  const { io } = d;
  const operatorTemplates = ["SPACE_SERVICE_STOP", "SPACE_SERVICE_LOGS"].filter((k) => current(k));
  const sd = await userSystemd(d);
  const ld = sd ? undefined : await userLaunchd(d);
  const host = sd ?? ld;
  const was = current("SPACE_SUPERVISOR") || "operator";
  let supervisor = was;
  if (!host?.ok) {
    io.say(`  Only operator here: ${host ? host.detail : "neither systemd nor launchd on this machine"}. The apps' services are units you install.`);
    supervisor = "operator";
  } else {
    io.say(`  space: ai-space writes one ${ld ? "LaunchAgent" : "user unit"} per app and starts, restarts and removes it with the manifest.`);
    io.say("  operator: units you install yourself; ai-space only probes them and stops them on uninstall.");
    // A fresh machine gets the space; one whose .env already names the operator's templates keeps them.
    const def = current("SPACE_SUPERVISOR") || (operatorTemplates.length ? "operator" : "space");
    supervisor = (await io.ask("Who runs the apps' services", { default: def, choices: ["space", "operator"] })).trim();
  }
  if (supervisor !== was) set("SPACE_SUPERVISOR", supervisor);
  if (supervisor === "space" && operatorTemplates.length) {
    for (const k of operatorTemplates) set(k, "");
    io.say(`  ${operatorTemplates.join(" and ")} cleared: they describe the operator's units.`);
    io.say("  Apps whose own unit is still enabled keep running under it and show `conflict` until you");
    io.say("  hand them over (space app supervise <app>), or disable that unit");
    io.say(`  (${ld ? "launchctl bootout gui/$(id -u)/<app> && launchctl disable gui/$(id -u)/<app>" : "systemctl --user disable --now <app>"}) and run \`space app sync <app>\`.`);
  }
}

/** Asks for a value that can be taken away again: an empty line keeps the one shown, so clearing it takes a word. */
async function askOrNone(io: SetupIO, question: string, current: string): Promise<string> {
  const answer = (await io.ask(question, { default: current })).trim();
  return answer.toLowerCase() === "none" ? "" : answer;
}

async function sectionGithub(sec: Section): Promise<void> {
  const { d, set, current } = sec;
  const { io } = d;
  io.say("  `space app new` then creates a repository for each new app under this owner and pushes to it.");
  io.say("  Without an owner, new apps stay local git repositories; cloning public apps needs only git.");
  const owner = await askOrNone(io, "GitHub owner (user or organisation; none turns it off)", current("SPACE_GITHUB_OWNER"));
  set("SPACE_GITHUB_OWNER", owner);
  if (owner) set("SPACE_GITHUB_VISIBILITY", await io.ask("Visibility of new repositories", { default: current("SPACE_GITHUB_VISIBILITY") || "private", choices: ["private", "public"] }));
  if (owner) sayChecks(io, await checkExtensionTools(d, "github", sec.merged()));
}

async function sectionIngress(sec: Section): Promise<void> {
  const { d, set, current } = sec;
  const { io } = d;
  io.say("  ai-space keeps listening on loopback; the way in is a tunnel with an access layer in front (docs/ingress.md).");
  const router = (await io.ask("Router: none (one tunnel rule per app) or caddy (one wildcard rule; docs/router.md)", { default: current("SPACE_ROUTER") || "none", choices: ["none", "caddy"] })).trim().toLowerCase();
  if (router !== "none" || current("SPACE_ROUTER")) set("SPACE_ROUTER", router);
  if (router === "caddy") set("SPACE_DOMAIN", await io.ask("Domain of the wildcard rule (apps get <app>.<domain>)", { default: current("SPACE_DOMAIN") }));
  else set("SPACE_PANEL_HOST", await io.ask("Hostname of the panel (e.g. space.example.com)", { default: current("SPACE_PANEL_HOST") }));
  sayChecks(io, await checkExtensionTools(d, "ingress", sec.merged()));
}

async function sectionBackup(sec: Section): Promise<void> {
  const { d, set, current } = sec;
  const { io } = d;
  const hasS3 = Boolean(current("SPACE_S3_ACCESS_KEY_ID"));
  if (hasS3) io.say(`  S3 configured: ${current("SPACE_S3_ENDPOINT") || "aws"} bucket ${current("SPACE_S3_BUCKET") || "(per app)"}`);
  if (current("SPACE_BACKUP_URL")) io.say(`  SPACE_BACKUP_URL=${current("SPACE_BACKUP_URL")}`);
  io.say("  With S3 credentials, backups go to s3://<default bucket>/backups/<name>/ and apps that declare");
  io.say("  `storage.blobs: s3` use the bucket too. A directory (a mounted disk) needs no account (docs/backup.md).");
  const where = (await io.ask("Back up to: s3, dir, or skip", { default: hasS3 ? "skip" : "s3", choices: ["s3", "dir", "skip"] })).trim();
  if (where === "s3") {
    const s3 = await askS3(d);
    if (s3) {
      for (const [k, v] of Object.entries(s3)) set(k, v);
      // Turned off, or on elsewhere, in Settings: the bucket just given is meant.
      const url = current("SPACE_BACKUP_URL");
      if (url && !url.startsWith("s3://") && s3.SPACE_S3_BUCKET) set("SPACE_BACKUP_URL", `s3://${s3.SPACE_S3_BUCKET}/backups/${current("SPACE_NAME") || d.hostname()}/`);
    }
  } else if (where === "dir") {
    const cur = current("SPACE_BACKUP_URL").startsWith("file://") ? current("SPACE_BACKUP_URL").slice("file://".length) : "";
    const dir = (await io.ask("  Absolute directory", { default: cur })).trim().replace(/\/?$/, "/");
    if (!dir.startsWith("/")) io.say("  not an absolute path; skipped");
    else set("SPACE_BACKUP_URL", `file://${dir}`);
  }
  sayChecks(io, await checkExtensionTools(d, "backup", sec.merged()));
}

async function sectionNotifications({ d, set, current }: Section): Promise<void> {
  const { io } = d;
  const existingDefault = current("SPACE_NOTIFY_DEFAULT");
  if (existingDefault) io.say(`  default channel is set (${existingDefault.split("://")[0]}://…)`);
  if (await io.confirm(existingDefault ? "Replace the default channel?" : "Configure a notification channel now?", !existingDefault)) {
    const url = await askChannel(d);
    if (url) {
      set("SPACE_NOTIFY_DEFAULT", url);
      if (await io.confirm("Report tasks that fail three times in a row to it (SPACE_NOTIFY_TASKS=default)?", true)) set("SPACE_NOTIFY_TASKS", "default");
    }
  } else if (existingDefault && !current("SPACE_NOTIFY_TASKS")) {
    if (await io.confirm("Report failing tasks to the default channel (SPACE_NOTIFY_TASKS=default)?", true)) set("SPACE_NOTIFY_TASKS", "default");
  }
}

async function sectionPeers({ d, set, current }: Section): Promise<void> {
  const { io } = d;
  io.say("  Only with a second machine; see docs/peers.md.");
  const hub = current("SPACE_HUB_TOKEN");
  if (hub) io.say(`  SPACE_HUB_TOKEN is set (${mask(hub)}): a hub may list this machine.`);
  if (await io.confirm(hub ? "Rotate the hub token?" : "Will a hub on another machine list this one as a peer?", false)) {
    const t = d.randomToken();
    set("SPACE_HUB_TOKEN", t);
    io.say(`  SPACE_HUB_TOKEN=${t}`);
    io.say(`  On the hub: SPACE_PEER_${(current("SPACE_NAME") || d.hostname()).toUpperCase().replace(/[^A-Z0-9]/g, "_")}_TOKEN=<that value>`);
  }
  const peers = Object.keys(d.env).filter((k) => /^SPACE_PEER_[A-Z0-9_]+$/.test(k) && !/_(TOKEN|HEADERS|REFRESH)$/.test(k));
  if (peers.length) io.say(`  peers listed here: ${peers.map((k) => k.slice("SPACE_PEER_".length).toLowerCase()).join(", ")}`);
  while (await io.confirm("Add a peer this panel should merge?", false)) {
    const p = await askPeer(d);
    if (!p) break;
    for (const [k, v] of Object.entries(p)) set(k, v);
  }
}

const SECTIONS: Record<Extension, (sec: Section) => Promise<void>> = {
  github: sectionGithub,
  ingress: sectionIngress,
  backup: sectionBackup,
  notifications: sectionNotifications,
  peers: sectionPeers,
};

/**
 * What is left on Cloudflare: the `cf` commands of cloudflare.ts when the
 * hostnames are known (the router's domain or SPACE_PANEL_HOST), else in words.
 */
async function sayEdgePlan(d: SetupDeps, env: Record<string, string | undefined>): Promise<void> {
  const { io } = d;
  const v = (k: string) => env[k]?.trim() ?? "";
  const port = portOf(env);
  const domain = v("SPACE_DOMAIN").replace(/\.$/, "");
  const panelHost = v("SPACE_PANEL_HOST") || (domain ? `space.${domain}` : "");
  const zone = domain || panelHost.split(".").slice(1).join(".");
  if (!panelHost || !zone.includes(".")) {
    io.say("Next, for outside access (docs/install.md; the cf commands for Cloudflare are in docs/cloudflare.md):");
    io.say(`  - a tunnel with the hostname  space.<your-domain>  →  http://127.0.0.1:${port}`);
    io.say("  - an access layer on that hostname allowing only you, before it goes live (Cloudflare Access)");
    io.say("  - one hostname per app page (or SPACE_ROUTER=caddy and one wildcard), then that hostname as `url` in the app's space.yaml");
    return;
  }
  const git = await d.run(["git", "config", "--global", "user.email"]);
  const email = git.code === 0 && git.stdout.trim() ? git.stdout.trim() : "you@example.com";
  const machine = v("SPACE_NAME") || d.hostname();
  const cmds = cfCommands({
    machine,
    zone,
    panelHost,
    panelPort: port,
    ...(v("SPACE_ROUTER") === "caddy" ? { routerPort: Number(v("SPACE_ROUTER_PORT") || 8080) } : {}),
    email,
  });
  io.say(`Next, on Cloudflare, from any machine with cf (docs/cloudflare.md). Access allows ${email}; change the body if that is wrong.`);
  for (const line of renderCfScript(cmds)) io.say(`  ${line}`);
  io.say("Then the cloudflared unit of docs/install.md with that token.");
}

/* ------------------------------------------------------------------------ */
/* Questions                                                                */
/* ------------------------------------------------------------------------ */

async function askNumber(io: SetupIO, q: string, def: string): Promise<string> {
  for (;;) {
    const v = await io.ask(q, { default: def });
    if (/^\d+$/.test(v) && Number(v) > 0) return v;
    io.say("  a positive whole number, please");
  }
}

async function askChannel(d: SetupDeps): Promise<string | undefined> {
  const { io } = d;
  const kind = (await io.ask(`Kind (${FORM_KINDS.join(", ")}, or skip)`, { default: "telegram", choices: [...FORM_KINDS, "skip"] })) as ChannelKind | "skip";
  if (kind === "skip") return undefined;
  const form = CHANNEL_FORMS[kind];
  if (form.hint) io.say(`  ${form.hint}`);
  const answers: Record<string, string> = {};
  for (const f of form.fields) {
    if (kind === "telegram" && f.key === "chat" && answers.token) {
      const found = await telegramChats(d, answers.token);
      if (found.length) {
        io.say("  chats that wrote to the bot recently:");
        for (const c of found) io.say(`    ${c.id}  ${c.title}`);
        f.default = found[0]!.id;
      } else {
        io.say("  no recent message to the bot found; send it one and re-run, or type the id");
      }
    }
    for (;;) {
      const v = await io.ask(`  ${f.prompt}${f.optional ? " (optional)" : ""}`, { default: f.default, secret: f.secret });
      if (v || f.optional) {
        answers[f.key] = v;
        break;
      }
      io.say("  required");
    }
  }
  const url = form.build(answers);
  let channel: Channel;
  try {
    channel = parseChannelUrl("default", url);
  } catch (e) {
    io.say(`  ${(e as Error).message}`);
    return undefined;
  }
  if (await io.confirm("Send a test message now?", true)) {
    try {
      await d.sendTest(channel, "default");
      io.say("  sent; check the chat.");
    } catch (e) {
      io.say(`  failed: ${(e as Error).message}`);
      if (!(await io.confirm("Keep this channel anyway?", false))) return undefined;
    }
  }
  return url;
}

/** Telegram's getUpdates, as far as setup reads it: each update's chat, an update without one skipped. */
const telegramUpdates = object({
  ok: unknown,
  result: lenient(array(lenient(object({ message: lenient(object({ chat: lenient(object({ id: number, title: lenient(string), username: lenient(string), first_name: lenient(string) })) })) })))),
});

/** What setup prints of a peer's snapshot: its name and how many apps. */
const peerSnapshotSummary = object({ name: lenient(string), apps: lenient(array(unknown)) });

async function telegramChats(d: SetupDeps, token: string): Promise<{ id: string; title: string }[]> {
  try {
    const res = await d.fetch(`https://api.telegram.org/bot${token}/getUpdates`, { signal: AbortSignal.timeout(10_000) });
    const body = decodeValue(await res.json(), telegramUpdates, "Telegram getUpdates");
    if (!body.ok) return [];
    const seen = new Map<string, string>();
    for (const u of body.result ?? []) {
      const c = u?.message?.chat;
      if (c) seen.set(String(c.id), c.title ?? c.username ?? c.first_name ?? "");
    }
    return [...seen].map(([id, title]) => ({ id, title }));
  } catch {
    return [];
  }
}

async function askS3(d: SetupDeps): Promise<Record<string, string> | undefined> {
  const { io } = d;
  io.say("  R2: bucket → Manage R2 API Tokens → Object Read & Write scoped to the bucket; endpoint https://<account-id>.r2.cloudflarestorage.com");
  const cur = (k: string) => d.env[k]?.trim() ?? "";
  const endpoint = await askOrNone(io, "  Endpoint (none for AWS S3)", cur("SPACE_S3_ENDPOINT"));
  // A region kept from the endpoint just cleared (R2's "auto") would not do for AWS.
  const cleared = !endpoint && Boolean(cur("SPACE_S3_ENDPOINT"));
  const region = await io.ask("  Region", { default: (cleared ? "" : cur("SPACE_S3_REGION")) || (endpoint.includes("r2.cloudflarestorage.com") ? "auto" : "us-east-1") });
  const accessKeyId = await io.ask("  Access key id", { default: cur("SPACE_S3_ACCESS_KEY_ID"), secret: true });
  const secretAccessKey = await io.ask("  Secret access key", { default: cur("SPACE_S3_SECRET_ACCESS_KEY"), secret: true });
  const bucket = await io.ask("  Default bucket", { default: cur("SPACE_S3_BUCKET") });
  if (!accessKeyId || !secretAccessKey || !bucket) {
    io.say("  incomplete; skipped");
    return undefined;
  }
  try {
    await d.probeS3({ endpoint, region, accessKeyId, secretAccessKey, bucket });
    io.say("  bucket reachable.");
  } catch (e) {
    io.say(`  list failed: ${(e as Error).message}`);
    if (!(await io.confirm("Keep these credentials anyway?", false))) return undefined;
  }
  return {
    SPACE_S3_ENDPOINT: endpoint,
    SPACE_S3_REGION: region,
    SPACE_S3_ACCESS_KEY_ID: accessKeyId,
    SPACE_S3_SECRET_ACCESS_KEY: secretAccessKey,
    SPACE_S3_BUCKET: bucket,
  };
}

async function askPeer(d: SetupDeps): Promise<Record<string, string> | undefined> {
  const { io } = d;
  const name = await io.ask("  Peer name (lowercase; its apps show as <name>/<app>)");
  if (!PEER_NAME_RE.test(name)) {
    io.say("  invalid name; skipped");
    return undefined;
  }
  const url = await io.ask("  Peer URL (its panel hostname on its tunnel)");
  const token = await io.ask("  Its SPACE_HUB_TOKEN", { secret: true });
  if (!/^https?:\/\//.test(url) || !token) {
    io.say("  incomplete; skipped");
    return undefined;
  }
  const key = `SPACE_PEER_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  const out: Record<string, string> = { [key]: url, [`${key}_TOKEN`]: token };
  if (await io.confirm("  Is an access layer in front of it that does not exempt /api/peer/*?", false)) {
    const id = await io.ask("  CF-Access-Client-Id", { secret: true });
    const secret = await io.ask("  CF-Access-Client-Secret", { secret: true });
    if (id && secret) out[`${key}_HEADERS`] = `CF-Access-Client-Id: ${id}; CF-Access-Client-Secret: ${secret}`;
  }
  try {
    const res = await d.fetch(`${url.replace(/\/$/, "")}/api/peer/snapshot`, {
      headers: { authorization: `Bearer ${token}`, ...(out[`${key}_HEADERS`] ? headersFrom(out[`${key}_HEADERS`]!) : {}) },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const snap = decodeValue(await res.json(), peerSnapshotSummary, "the peer's snapshot");
      io.say(`  reachable: ${snap.name ?? "?"} with ${snap.apps?.length ?? 0} apps.`);
    } else {
      io.say(`  ${res.status} from the peer${res.status === 401 ? " (token rejected)" : res.status === 302 ? " (an access layer answered; add its service token)" : ""}`);
      if (!(await io.confirm("  Keep it anyway?", false))) return undefined;
    }
  } catch (e) {
    io.say(`  not reachable: ${(e as Error).message}`);
    if (!(await io.confirm("  Keep it anyway?", false))) return undefined;
  }
  return out;
}

function headersFrom(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const i = part.indexOf(":");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/* ------------------------------------------------------------------------ */
/* Real dependencies                                                        */
/* ------------------------------------------------------------------------ */

/** Thrown by the terminal when stdin ends before the walk-through does. */
export class SetupAborted extends Error {}

/**
 * A terminal on stdin/stdout. One readline for the whole session; lines that
 * arrive before they are asked for (a pipe) are queued in order, and end of
 * input aborts the walk-through instead of answering every later question
 * with an empty line.
 */
export function terminalIO(): SetupIO {
  const write = (s: string) => process.stdout.write(s);
  const queue: string[] = [];
  const waiting: ((line: string | undefined) => void)[] = [];
  let closed = false;
  let started = false;
  const start = () => {
    started = true;
    const rl = createInterface({ input: process.stdin, terminal: false });
    rl.on("line", (line) => (waiting.length ? waiting.shift()!(line) : queue.push(line)));
    rl.on("close", () => {
      closed = true;
      while (waiting.length) waiting.shift()!(undefined);
    });
  };
  const readLine = (): Promise<string> => {
    if (!started) start();
    if (queue.length) return Promise.resolve(queue.shift()!);
    if (closed) throw new SetupAborted("input closed");
    return new Promise((resolve, reject) => {
      waiting.push((line) => (line === undefined ? reject(new SetupAborted("input closed")) : resolve(line)));
    });
  };
  return {
    say: (line = "") => write(`${line}\n`),
    async ask(question, opts = {}) {
      for (;;) {
        const shown = opts.default === undefined || opts.default === "" ? "" : ` [${opts.secret ? mask(opts.default) : opts.default}]`;
        write(`${question}${shown}: `);
        const raw = (await readLine()).trim();
        const v = raw === "" ? (opts.default ?? "") : raw;
        if (!opts.choices || opts.choices.includes(v)) return v;
        write(`  one of: ${opts.choices.join(", ")}\n`);
      }
    },
    async confirm(question, def) {
      write(`${question} [${def ? "Y/n" : "y/N"}]: `);
      const raw = (await readLine()).trim().toLowerCase();
      if (raw === "") return def;
      return raw === "y" || raw === "yes";
    },
  };
}

export function realDeps(io: SetupIO, ws: Workspace, env: Record<string, string | undefined> = process.env): SetupDeps {
  return {
    io,
    ws,
    env,
    which: async (cmd) => Bun.which(cmd) ?? undefined,
    async run(cmd, opts = {}) {
      try {
        const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...env, TERM: "dumb" } as Record<string, string> });
        const timer = opts.timeoutMs ? setTimeout(() => proc.kill(), opts.timeoutMs) : undefined;
        const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        if (timer) clearTimeout(timer);
        return { code, stdout, stderr };
      } catch (e) {
        return { code: 127, stdout: "", stderr: (e as Error).message };
      }
    },
    async probeS3(t) {
      const { S3Client } = await import("bun");
      const client = new S3Client({
        accessKeyId: t.accessKeyId,
        secretAccessKey: t.secretAccessKey,
        bucket: t.bucket,
        ...(t.endpoint ? { endpoint: t.endpoint } : {}),
        ...(t.region ? { region: t.region } : {}),
      });
      await client.list({ maxKeys: 1 });
    },
    async sendTest(channel, name) {
      await TRANSPORTS[channel.kind](
        {
          channel,
          appTitle: "space",
          notification: {
            id: `setup-${Date.now()}`,
            app: SPACE_APP,
            level: "success",
            title: "ai-space setup",
            text: `Channel "${name}" on ${hostname()} works.`,
            createdAt: Date.now(),
          },
        },
        fetch,
        () => {},
      );
    },
    fetch,
    randomToken: () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
    hostname: () => hostname().split(".")[0]!.toLowerCase(),
    async service() {
      const { realServiceDeps, serviceRestart, serviceStatus } = await import("../../space/services/server.ts");
      const d = { ...realServiceDeps(), env: { ...env, SPACE_HOME: ws.home } };
      const s = await serviceStatus(d);
      return { installed: s.installed, restart: async () => void (await serviceRestart(d)), logs: s.logs };
    },
  };
}
