/**
 * Global shortcuts through xdg-desktop-portal (`org.freedesktop.portal.GlobalShortcuts`, version 1
 * and 2), the one way a Wayland app may learn that a key was pressed and released while another
 * app is in front (docs/electron-desktop.md#the-keys). KDE Plasma 6, GNOME 48 and later, and
 * Hyprland implement it; the compositor owns the key: the person picks or confirms it in the
 * system's own dialog, and the portal reports `Activated` on press and `Deactivated` on release.
 *
 * The flow: a session (`CreateSession`), then `BindShortcuts` with this client's shortcuts and a
 * preferred trigger each; both answer through a `Request` object's `Response` signal, which is
 * listened to before the call (its path is known in advance: `…/request/<sender>/<token>`). The
 * session lives as long as this connection; `Session.Closed` or a lost bus ends it.
 *
 * No Electron: the bus is injected (src/main/linux/dbus.ts in the client, an in-memory one in the
 * tests, the real portal with a stand-in backend in dev/portal-check.ts).
 */
import { senderToken, unwrap, Variant } from "../../shared/dbus-wire.ts";
import type { Bus } from "./dbus.ts";

export const PORTAL = { name: "org.freedesktop.portal.Desktop", path: "/org/freedesktop/portal/desktop", iface: "org.freedesktop.portal.GlobalShortcuts" } as const;
const REQUEST = "org.freedesktop.portal.Request";
const SESSION = "org.freedesktop.portal.Session";

export type PortalShortcut = { id: string; description: string; preferredTrigger?: string };

export type PortalState =
  | { state: "off" }
  | { state: "connecting" }
  /** Bound: each shortcut's trigger as the system describes it ("" while the person has not picked one). */
  | { state: "bound"; version: number; triggers: Record<string, string> }
  | { state: "unavailable"; reason: "no-bus" | "no-portal" | "refused" | "closed" | "failed"; detail?: string };

export type PortalDeps = {
  connect: () => Promise<Bus>;
  log: (line: string) => void;
  /** A fresh token for a request or a session (letters, digits and _ only). */
  token?: () => string;
  /** The app's desktop id, registered with the portal when it offers `org.freedesktop.host.portal.Registry` (1.19+). */
  appId?: string;
  onState: (s: PortalState) => void;
  onKey: (id: string, down: boolean, timestamp: number) => void;
  /** How long a `BindShortcuts` may wait for the person to answer the system's dialog. */
  bindTimeoutMs?: number;
};

let counter = 0;
const defaultToken = () => `aispace_${process.pid}_${++counter}_${Math.floor(Math.random() * 1e6)}`;

export class PortalShortcuts {
  private bus: Bus | null = null;
  private session: string | null = null;
  private version = 0;
  private stops: (() => void)[] = [];
  private current: PortalState = { state: "off" };
  private generation = 0;

  constructor(private readonly d: PortalDeps) {}

  get state(): PortalState {
    return this.current;
  }

  private set(s: PortalState): void {
    this.current = s;
    this.d.onState(s);
  }

  /** Opens a session and binds the shortcuts (the system may ask the person first). Calling it again starts over. */
  async start(shortcuts: PortalShortcut[]): Promise<PortalState> {
    this.stop();
    if (!shortcuts.length) return this.current;
    const gen = ++this.generation;
    this.set({ state: "connecting" });
    let bus: Bus;
    try {
      bus = await this.d.connect();
    } catch (e) {
      return this.fail(gen, { state: "unavailable", reason: "no-bus", detail: (e as Error).message });
    }
    if (gen !== this.generation) {
      bus.close();
      return this.current;
    }
    this.bus = bus;
    bus.onClose((why) => {
      if (this.bus === bus && gen === this.generation) this.lost(`the session bus went away (${why})`);
    });
    try {
      this.version = await this.portalVersion(bus);
    } catch (e) {
      return this.fail(gen, { state: "unavailable", reason: "no-portal", detail: (e as Error).message });
    }
    await this.register(bus);
    try {
      const [code, results] = await this.request(bus, "CreateSession", "a{sv}", (token) => [{ handle_token: new Variant("s", token), session_handle_token: new Variant("s", this.token()) }]);
      if (gen !== this.generation) return this.current;
      if (code !== 0) return this.fail(gen, { state: "unavailable", reason: code === 1 ? "refused" : "failed", detail: `CreateSession answered ${code}` });
      const session = String(unwrap(results.session_handle) ?? "");
      if (!session) return this.fail(gen, { state: "unavailable", reason: "failed", detail: "CreateSession gave no session" });
      this.session = session;
      await this.listen(bus, session, gen);
      const list = shortcuts.map((s) => [s.id, { description: new Variant("s", s.description), ...(s.preferredTrigger ? { preferred_trigger: new Variant("s", s.preferredTrigger) } : {}) }]);
      const [bound, res] = await this.request(bus, "BindShortcuts", "oa(sa{sv})sa{sv}", (token) => [session, list, "", { handle_token: new Variant("s", token) }], this.d.bindTimeoutMs ?? 5 * 60_000);
      if (gen !== this.generation) return this.current;
      if (bound !== 0) return this.fail(gen, { state: "unavailable", reason: bound === 1 ? "refused" : "failed", detail: `BindShortcuts answered ${bound}` });
      const triggers = triggersOf(unwrap(res.shortcuts), shortcuts);
      this.d.log(`voice: the portal bound ${Object.entries(triggers).map(([k, v]) => `${k}=${v || "(none yet)"}`).join(", ")} (GlobalShortcuts version ${this.version})`);
      this.set({ state: "bound", version: this.version, triggers });
      return this.current;
    } catch (e) {
      return this.fail(gen, { state: "unavailable", reason: "failed", detail: (e as Error).message });
    }
  }

  /** The system's own page for this app's shortcuts (version 2's `ConfigureShortcuts`); false where the portal has none. */
  async configure(): Promise<boolean> {
    if (!this.bus || !this.session || this.version < 2) return false;
    try {
      await this.bus.call({ destination: PORTAL.name, path: PORTAL.path, interface: PORTAL.iface, member: "ConfigureShortcuts", signature: "osa{sv}", body: [this.session, "", {}] });
      return true;
    } catch (e) {
      this.d.log(`voice: ConfigureShortcuts: ${(e as Error).message}`);
      return false;
    }
  }

  stop(): void {
    this.teardown();
    if (this.current.state !== "off") this.set({ state: "off" });
  }

  private teardown(): void {
    this.generation++;
    for (const s of this.stops) s();
    this.stops = [];
    const bus = this.bus;
    const session = this.session;
    this.bus = null;
    this.session = null;
    if (bus) {
      if (session) void bus.call({ destination: PORTAL.name, path: session, interface: SESSION, member: "Close" }).catch(() => {}).finally(() => bus.close());
      else bus.close();
    }
  }

  private token(): string {
    return (this.d.token ?? defaultToken)();
  }

  private fail(gen: number, s: PortalState): PortalState {
    if (gen !== this.generation) return this.current;
    if (s.state === "unavailable") this.d.log(`voice: the portal's shortcuts: ${s.reason}${s.detail ? ` (${s.detail})` : ""}`);
    this.teardown();
    this.set(s);
    return s;
  }

  private lost(detail: string): void {
    const gen = this.generation;
    this.fail(gen, { state: "unavailable", reason: "closed", detail });
  }

  private async portalVersion(bus: Bus): Promise<number> {
    const [v] = await bus.call({ destination: PORTAL.name, path: PORTAL.path, interface: "org.freedesktop.DBus.Properties", member: "Get", signature: "ss", body: [PORTAL.iface, "version"], timeoutMs: 5000 });
    const n = Number(unwrap(v));
    if (!Number.isFinite(n) || n < 1) throw new Error(`no ${PORTAL.iface} on this portal`);
    return n;
  }

  /** xdg-desktop-portal 1.19+ learns a host app's id from it; older ones do not have it, which is fine. */
  private async register(bus: Bus): Promise<void> {
    if (!this.d.appId) return;
    try {
      await bus.call({ destination: PORTAL.name, path: PORTAL.path, interface: "org.freedesktop.host.portal.Registry", member: "Register", signature: "sa{sv}", body: [this.d.appId, {}], timeoutMs: 3000 });
    } catch {
      // Not offered, or already known.
    }
  }

  /** A portal request: listens to its Response first, then calls; answers the response's code and results. */
  private async request(bus: Bus, member: string, signature: string, body: (token: string) => unknown[], timeoutMs = 30_000): Promise<[number, Record<string, unknown>]> {
    const token = this.token();
    const expected = `${PORTAL.path}/request/${senderToken(bus.uniqueName)}/${token}`;
    let settle!: (r: [number, Record<string, unknown>]) => void;
    const answer = new Promise<[number, Record<string, unknown>]>((r) => (settle = r));
    const on = (path: string) => bus.onSignal({ sender: PORTAL.name, path, interface: REQUEST, member: "Response" }, (m) => settle([Number(m.body[0]), (m.body[1] ?? {}) as Record<string, unknown>]));
    const offs = [await on(expected)];
    try {
      const [handle] = await bus.call({ destination: PORTAL.name, path: PORTAL.path, interface: PORTAL.iface, member, signature, body: body(token) });
      // A portal older than predictable request paths answers another one.
      if (typeof handle === "string" && handle !== expected) offs.push(await on(handle));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${member} got no response`)), timeoutMs)));
      try {
        return await Promise.race([answer, late]);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      for (const off of offs) off();
    }
  }

  private async listen(bus: Bus, session: string, gen: number): Promise<void> {
    const mine = (sess: unknown) => gen === this.generation && sess === session;
    this.stops.push(
      await bus.onSignal({ sender: PORTAL.name, path: PORTAL.path, interface: PORTAL.iface, member: "Activated" }, (m) => {
        if (mine(m.body[0])) this.d.onKey(String(m.body[1]), true, Number(m.body[2] ?? 0));
      }),
      await bus.onSignal({ sender: PORTAL.name, path: PORTAL.path, interface: PORTAL.iface, member: "Deactivated" }, (m) => {
        if (mine(m.body[0])) this.d.onKey(String(m.body[1]), false, Number(m.body[2] ?? 0));
      }),
      await bus.onSignal({ sender: PORTAL.name, path: PORTAL.path, interface: PORTAL.iface, member: "ShortcutsChanged" }, (m) => {
        if (!mine(m.body[0]) || this.current.state !== "bound") return;
        const triggers = { ...this.current.triggers, ...triggersOf(m.body[1], []) };
        this.set({ ...this.current, triggers });
      }),
      await bus.onSignal({ sender: PORTAL.name, path: session, interface: SESSION, member: "Closed" }, () => {
        if (gen === this.generation) this.lost("the portal closed the session");
      }),
    );
  }
}

/** `a(sa{sv})` of shortcuts as id → the trigger's description ("" when none is set); ids asked for but missing are "". */
export function triggersOf(raw: unknown, asked: readonly PortalShortcut[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of asked) out[s.id] = "";
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (!Array.isArray(item) || typeof item[0] !== "string") continue;
    const props = (item[1] ?? {}) as Record<string, unknown>;
    const t = unwrap(props.trigger_description);
    out[item[0]] = typeof t === "string" ? t : "";
  }
  return out;
}
