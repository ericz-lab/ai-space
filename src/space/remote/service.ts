import type { Server } from "bun";
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, X509Certificate } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderSVG } from "uqr";
import type { AuthService } from "../auth/service.ts";
import { boolean, decode, object, optional, string } from "../decode.ts";
import { privateDirectory, writeFileAtomic } from "../host-fs.ts";
import { proxyFor } from "../proxy-env.ts";
import { type AcmeOptions, newKey, requestCertificate } from "./acme.ts";
import { whyApart } from "./apart.ts";
import { RemoteDoor, serveEntry } from "./entry.ts";
import { type LinkOptions, type LinkState, RelayLink } from "./link.ts";
import { PairingBook, type PairingView } from "./pairing.ts";
import { PAIR_PATH } from "./page.ts";
import { CONNECT_LABEL, DEFAULT_RELAY, type RelayAddress, spaceLabel } from "./protocol.ts";
import type { Apart } from "./trouble.ts";

/**
 * Remote access (docs/remote.md): off until the person turns it on. On, the Space dials the relay, gets a certificate
 * for its own name there, opens the remote entry behind it and pairs devices. What it keeps is in `<workspace>/remote/`,
 * readable by this user alone: `settings.json`, `identity.pem` (the key its name is made from), `account.pem` and
 * `certificate.json`.
 */

const settingsFile = object({ enabled: boolean, terminal: optional(boolean) });
const certificateFile = object({ host: string, key: string, cert: string });
type Certificate = { host: string; key: string; cert: string };

/** `refused`: the relay does not take this Space; `certificate`: waiting for one; `ready`: a paired device gets in. */
export type RemoteState = "off" | "connecting" | "certificate" | "ready" | "refused";
export type RemoteView = {
  enabled: boolean;
  terminal: boolean;
  state: RemoteState;
  relay: string;
  /** Why it is not ready, in the words of what failed. */
  problem?: string;
  /** The word the relay refused this Space with (protocol.ts `Refusal`), and for a Space that waits its turn about when that is. */
  refusal?: string;
  refusalAt?: string;
  /** The relay has not answered for a while, and what this machine finds about it. */
  apart?: Apart;
  /** When a certificate that was not given is asked for again. */
  retryAt?: string;
  /** The month's amount at the relay is used up: until then what passes is slow. */
  slowUntil?: string;
  url?: string;
  /** The name this Space has at the relay, for a relay that asks for a list. */
  label?: string;
  devices: { id: number; name: string; createdAt: string; lastSeenAt: string | null }[];
};

export type RemoteOptions = {
  home: string;
  relay?: RelayAddress;
  auth: AuthService;
  /** What the entry serves: the Space's whole route table, unwrapped of the checks of its own port. */
  routes: () => Record<string, unknown>;
  app: (req: Request, server: Server<any>) => unknown;
  websocket: Parameters<typeof serveEntry>[0]["websocket"];
  /** The entry's origin while it is open (packages/gateway.ts `setRemoteBase`), and the end of what was opened through it. */
  onOrigin: (origin: string | undefined) => void;
  endApps: () => void;
  log?: (line: string) => void;
  /** For tests. */
  dial?: LinkOptions["dial"];
  retryMs?: number;
  acme?: Pick<AcmeOptions, "directory" | "fetch" | "pollMs" | "settleMs">;
  watchMs?: number;
  apart?: { afterMs: number; why: () => Promise<Apart> };
};

const RENEW_LOOK_MS = 6 * 3600_000;
/** How long the relay may be away before the reason is looked for: a restart of it or a change of network is over by then. */
const APART_MS = 8000;
/** An authority counts failures by the hour, so a failed request waits long before the next. */
const CERTIFICATE_RETRY_MS = [2 * 60_000, 30 * 60_000, 6 * 3600_000];

export class RemoteAccess {
  private settings = { enabled: false, terminal: false };
  private link?: RelayLink;
  private at: LinkState = { state: "connecting" };
  private entry?: { server: Server<any>; path: string; host: string; port: number; door: RemoteDoor };
  private certificate?: Certificate;
  private problem?: string;
  private getting?: { host: string; stop: AbortController };
  private failures = 0;
  private notBefore = 0;
  private awaySince?: number;
  private slowUntil?: string;
  private apart?: Apart;
  private lookLater?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;
  private renew?: ReturnType<typeof setInterval>;
  private watch?: ReturnType<typeof setInterval>;
  private live = new Set<number>();
  private sockets = 0;
  private socketDir?: string;
  private changing: Promise<unknown> = Promise.resolve();
  readonly pairings: PairingBook;

  constructor(private readonly o: RemoteOptions) {
    this.pairings = new PairingBook({ addDevice: (name) => { const { device, token } = o.auth.addDevice(name); this.live.add(device.id); return token; } });
  }

  private get dir(): string { return join(this.o.home, "remote"); }
  private get relay(): RelayAddress { return this.o.relay ?? DEFAULT_RELAY; }

  /** Reads what was chosen before and, when it is on, begins. */
  async start(): Promise<void> {
    const kept = await this.read("settings.json");
    if (kept !== undefined) {
      try { const s = decode(kept, settingsFile, "remote/settings.json"); this.settings = { enabled: s.enabled, terminal: s.terminal === true }; }
      catch (e) { this.problem = (e as Error).message; this.o.log?.(`[remote] ${this.problem}; remote access stays off`); }
    }
    if (this.settings.enabled) await this.open().catch((e: unknown) => { this.problem = (e as Error).message; throw e; });
  }

  async stop(): Promise<void> { await this.changing.catch(() => {}); await this.shut(); if (this.socketDir) await rm(this.socketDir, { recursive: true, force: true }).catch(() => {}); }

  view(): RemoteView {
    const { state } = this.at;
    const shown: RemoteState = !this.settings.enabled ? "off" : state === "refused" ? "refused" : state === "connecting" ? "connecting" : this.entry ? "ready" : "certificate";
    const iso = (ms: number) => new Date(ms).toISOString();
    return {
      ...this.settings, state: shown, relay: `${this.relay.zone}:${this.relay.port}`,
      ...(this.at.state === "refused" ? { problem: this.at.reason, refusal: this.at.reason, ...(this.at.at ? { refusalAt: this.at.at } : {}) } : this.problem ? { problem: this.problem } : {}),
      ...(shown === "connecting" && this.apart ? { apart: this.apart } : {}), ...(shown === "certificate" && this.problem && this.notBefore > Date.now() ? { retryAt: iso(this.notBefore) } : {}),
      ...(shown === "ready" && this.slowUntil ? { slowUntil: this.slowUntil } : {}),
      ...(this.entry ? { url: this.entry.door.origin } : {}), ...(this.label ? { label: this.label } : {}),
      devices: this.o.auth.devices().map((d) => ({ id: d.id, name: d.name, createdAt: iso(d.createdAt), lastSeenAt: d.lastSeenAt === null ? null : iso(d.lastSeenAt) })),
    };
  }
  private label?: string;

  /** Changes what is chosen, one change at a time. */
  set(next: { enabled?: boolean; terminal?: boolean }): Promise<void> {
    const change = this.changing.catch(() => {}).then(async () => {
      const before = this.settings;
      const settings = { enabled: next.enabled ?? before.enabled, terminal: next.terminal ?? before.terminal };
      // First, so that a folder that cannot be closed to others leaves it off; turning it off asks for nothing.
      if (settings.enabled) await privateDirectory(this.dir);
      await this.write("settings.json", JSON.stringify(settings));
      this.settings = settings;
      // A terminal already open is closed with the others' connections when it is no longer allowed.
      if (before.terminal && !settings.terminal) this.link?.cut();
      if (before.enabled && !settings.enabled) void this.shut();
      if (!before.enabled && settings.enabled) await this.open();
    });
    this.changing = change;
    return change;
  }

  /** A new code for one phone, as the QR code to scan. */
  pair(): { id: string; url: string; svg: string; expiresAt: string } {
    if (!this.entry || this.at.state !== "connected") throw new Error("remote access is not ready yet");
    const { id, code, expiresAt } = this.pairings.start();
    const url = `${this.entry.door.origin}${PAIR_PATH}#${code}`;
    return { id, url, svg: renderSVG(url, { border: 2, ecc: "M" }), expiresAt };
  }
  pairing(id: string): PairingView | undefined { return this.pairings.view(id); }

  /** Takes a device's access away: its credential, the apps it has open and the connections it holds, now. */
  revoke(id: number): boolean {
    if (!this.o.auth.revokeDevice(id)) return false;
    this.live.delete(id);
    this.end();
    return true;
  }

  /**
   * Which connection is whose is not known below the TLS, so all are cut: a device still paired is back within
   * seconds, and one that is not gets nothing.
   */
  private end(): void { this.o.endApps(); this.link?.cut(); }

  private async open(): Promise<void> {
    await privateDirectory(this.dir);
    const key = await this.identity();
    const publicDer = createPublicKey(key).export({ format: "der", type: "spki" });
    // Known before the relay says it: a relay with a list is given this name first.
    this.label = spaceLabel(publicDer);
    this.live = new Set(this.o.auth.devices().map((d) => d.id));
    this.at = { state: "connecting" }; this.slowUntil = undefined; this.near();
    // The authority is not asked again before its time because of a switch turned off and on; until then the page says why.
    if (Date.now() >= this.notBefore) { this.problem = undefined; this.failures = 0; }
    this.link = new RelayLink({
      relay: this.relay, key, publicDer, entry: () => this.entry?.path,
      onState: (s) => this.moved(s), onSlow: (until) => { this.slowUntil = until; },
      ...(this.o.log ? { log: this.o.log } : {}), ...(this.o.dial ? { dial: this.o.dial } : { proxy: proxyFor(`${CONNECT_LABEL}.${this.relay.zone}`, this.relay.port, process.env) }), ...(this.o.retryMs ? { retryMs: this.o.retryMs } : {}),
    });
    this.link.start();
    this.renew = setInterval(() => void this.stand(), RENEW_LOOK_MS); this.renew.unref?.();
    // A credential may also be taken away by `space auth device-revoke`, another process, or the sign-in's own routes.
    this.watch = setInterval(() => {
      const now = new Set(this.o.auth.devices().map((d) => d.id));
      if ([...this.live].some((id) => !now.has(id))) this.end();
      this.live = now;
    }, this.o.watchMs ?? 3000);
    this.watch.unref?.();
  }

  /** Resolves when the entry's socket file is gone too. */
  private shut(): Promise<void> {
    clearInterval(this.renew); clearInterval(this.watch); clearTimeout(this.retry); this.near();
    this.getting?.stop.abort(new Error("remote access was turned off")); this.getting = undefined;
    this.pairings.clear();
    this.link?.stop(); this.link = undefined;
    this.at = { state: "connecting" };
    return this.closeEntry(true);
  }

  private moved(s: LinkState): void {
    if (s.state === "refused" && this.at.state !== "refused") this.o.log?.(`[remote] the relay ${this.relay.zone} does not take this space: ${s.reason}`);
    this.at = s;
    if (s.state === "connecting") this.away(); else this.near();
    if (s.state === "connected") void this.stand();
  }

  /** Told with every try to reach the relay. After a while without it, says why; one try can last minutes, so a clock looks too. */
  private away(): void {
    const after = this.o.apart?.afterMs ?? APART_MS;
    const since = (this.awaySince ??= Date.now());
    const look = async () => { const why = await (this.o.apart?.why() ?? whyApart(this.relay)); if (this.awaySince === since) this.apart = why; };
    if (Date.now() - since >= after) return void look();
    clearTimeout(this.lookLater);
    this.lookLater = setTimeout(() => void look(), since + after - Date.now());
    this.lookLater.unref?.();
  }
  private near(): void { clearTimeout(this.lookLater); this.awaySince = undefined; this.apart = undefined; }

  private async stand(): Promise<void> {
    try { await this.ready(); }
    catch (e) { this.problem = (e as Error).message; this.o.log?.(`[remote] the entry did not open: ${this.problem}`); }
  }

  /** Makes the entry stand under the name the relay gave, with a certificate that lasts. */
  private async ready(): Promise<void> {
    if (this.at.state !== "connected" || !this.settings.enabled) return;
    const { host, port } = this.at;
    this.certificate ??= await this.savedCertificate();
    const c = this.certificate;
    const left = c?.host === host ? lifeLeft(c) : 0;
    if (c && left > 0) {
      if (this.entry?.host !== host || this.entry.port !== port) await this.openEntry(c, host, port);
      if (left > 1 / 3) return;
    }
    // A relay that comes and goes does not make the authority be asked more often.
    if (this.getting?.host === host) return;
    if (Date.now() < this.notBefore) return this.askAgain();
    clearTimeout(this.retry);
    const stop = new AbortController();
    this.getting = { host, stop };
    const link = this.link;
    try {
      const accountKey = (await this.read("account.pem")) ?? await this.kept("account.pem", newKey());
      const got = await requestCertificate({ accountKey, names: [host, `*.${host}`], prove: (v) => link!.prove(v), signal: stop.signal, ...this.o.acme });
      if (stop.signal.aborted) return;
      this.certificate = { host, ...got };
      await this.kept("certificate.json", JSON.stringify(this.certificate));
      this.problem = undefined; this.failures = 0;
      if (this.at.state === "connected" && this.at.host === host) await this.openEntry(this.certificate, host, this.at.port);
      this.o.log?.(`[remote] certificate for ${host} until ${new X509Certificate(got.cert).validTo}`);
    } catch (e) {
      if (stop.signal.aborted) return;
      this.problem = (e as Error).message;
      this.o.log?.(`[remote] no certificate for ${host}: ${this.problem}`);
      const wait = CERTIFICATE_RETRY_MS[Math.min(this.failures++, CERTIFICATE_RETRY_MS.length - 1)]!;
      this.notBefore = Date.now() + wait;
      this.askAgain();
    } finally { if (this.getting?.stop === stop) this.getting = undefined; }
  }

  /** Looks again when the authority may be asked again. */
  private askAgain(): void {
    clearTimeout(this.retry);
    this.retry = setTimeout(() => void this.stand(), this.notBefore - Date.now() + 50);
    this.retry.unref?.();
  }

  private async openEntry(c: Certificate, host: string, port: number): Promise<void> {
    const path = await this.socketPath();
    if (!this.settings.enabled) return;
    const door = new RemoteDoor({ host, port, verifyDevice: (t) => this.o.auth.verifyDevice(t), pairings: this.pairings, terminal: () => this.settings.terminal });
    const server = serveEntry({ path, tls: c, door, routes: this.o.routes(), app: this.o.app, websocket: this.o.websocket });
    // On Windows the file has its directory's access list, and nobody without the right to write to it can connect.
    await chmod(path, 0o600).catch(() => {});
    void this.closeEntry(false);
    this.entry = { server, path, host, port, door };
    this.o.onOrigin(door.origin);
    this.o.log?.(`[remote] open at ${door.origin}`);
  }

  /** `now`: with what is still open on it; else that may finish on the certificate it began with. */
  private async closeEntry(now: boolean): Promise<void> {
    const { entry } = this;
    this.entry = undefined;
    if (now) this.o.onOrigin(undefined);
    if (!entry) return;
    const stopped = entry.server.stop(now);
    // Windows may keep the file until its listener is gone. One that stays is passed over by `socketPath`.
    await rm(entry.path, { force: true }).catch(() => stopped.then(() => rm(entry.path, { force: true }))).catch(() => {});
  }

  /**
   * In the workspace, or in the temporary folder when the path would be longer than a socket's may be. A file a killed
   * Space left there is removed; a name that cannot be freed is left for the next one.
   */
  private async socketPath(): Promise<string> {
    for (let tries = 0; ; tries++) {
      const name = `entry-${++this.sockets}.sock`;
      let path = join(this.dir, name);
      if (Buffer.byteLength(path) > 100) {
        if (!this.socketDir) { this.socketDir = await mkdtemp(join(tmpdir(), "space-")); await privateDirectory(this.socketDir); }
        path = join(this.socketDir, name);
      }
      try { await rm(path, { force: true }); return path; } catch (e) { if (tries >= 20) throw e; }
    }
  }

  private async identity(): Promise<KeyObject> {
    return createPrivateKey((await this.read("identity.pem")) ?? await this.kept("identity.pem", generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }) as string));
  }
  private async savedCertificate(): Promise<Certificate | undefined> {
    const kept = await this.read("certificate.json");
    if (kept === undefined) return undefined;
    try { return decode(kept, certificateFile, "remote/certificate.json"); } catch { return undefined; }
  }
  private async read(name: string): Promise<string | undefined> {
    const f = Bun.file(join(this.dir, name));
    return (await f.exists()) ? f.text() : undefined;
  }
  private async write(name: string, text: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(join(this.dir, name), text, { mode: 0o600 });
  }
  /** A secret: the folder is closed to others again first, for one that was deleted meanwhile. */
  private async kept(name: string, text: string): Promise<string> { await privateDirectory(this.dir); await this.write(name, text); return text; }
}

/** How much of a certificate's life is left, 0 to 1; none of one that is damaged or not its key's. */
function lifeLeft({ cert, key }: Certificate): number {
  try {
    const c = new X509Certificate(cert);
    if (!c.checkPrivateKey(createPrivateKey(key))) return 0;
    const from = Date.parse(c.validFrom), to = Date.parse(c.validTo);
    return Math.max(0, (to - Date.now()) / (to - from));
  } catch { return 0; }
}
