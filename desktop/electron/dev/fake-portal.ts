/**
 * A stand-in for a desktop's GlobalShortcuts backend (`org.freedesktop.impl.portal.GlobalShortcuts`,
 * what KDE's or GNOME's xdg-desktop-portal-* implements), for the real xdg-desktop-portal to talk to
 * on a private session bus (dev/portal-check.ts, dev/desktop-selftest.ts). It accepts every session
 * and binding without a dialog, gives each shortcut its preferred trigger, and presses and releases
 * a shortcut when asked (`press`), as the compositor would. Linux only; it never touches the
 * person's own session bus (the caller runs it inside `dbus-run-session`).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { unwrap, Variant } from "../src/shared/dbus-wire.ts";
import { DBusConnection } from "../src/main/linux/dbus.ts";

export const FAKE_BACKEND = "org.freedesktop.impl.portal.desktop.aispacefake";
const IMPL = "org.freedesktop.impl.portal.GlobalShortcuts";
const PATH = "/org/freedesktop/portal/desktop";

export type FakeBackend = {
  sessions: { handle: string; appId: string; shortcuts: string[] }[];
  log: string[];
  press(id: string, down: boolean): void;
  close(): void;
};

/** The files that make xdg-desktop-portal pick this backend (`XDG_DESKTOP_PORTAL_DIR`, a portals.conf), and the environment that points at them. */
export async function backendConfig(dir: string): Promise<Record<string, string>> {
  const portals = join(dir, "portals");
  const conf = join(dir, "config", "xdg-desktop-portal");
  await mkdir(portals, { recursive: true });
  await mkdir(conf, { recursive: true });
  await writeFile(join(portals, "aispacefake.portal"), `[portal]\nDBusName=${FAKE_BACKEND}\nInterfaces=${IMPL};\nUseIn=aispacefake\n`);
  await writeFile(join(conf, "aispacefake-portals.conf"), `[preferred]\ndefault=aispacefake\n`);
  return { XDG_DESKTOP_PORTAL_DIR: portals, XDG_CONFIG_HOME: join(dir, "config"), XDG_CURRENT_DESKTOP: "aispacefake" };
}

export async function startFakeBackend(env: Record<string, string | undefined> = process.env): Promise<FakeBackend> {
  const c = await DBusConnection.session(env);
  const state: FakeBackend = {
    sessions: [],
    log: [],
    press(id, down) {
      for (const s of state.sessions) if (s.shortcuts.includes(id)) c.emit(PATH, IMPL, down ? "Activated" : "Deactivated", "osta{sv}", [s.handle, id, BigInt(Date.now()), {}]);
      state.log.push(`${down ? "press" : "release"} ${id}`);
    },
    close: () => c.close(),
  };
  c.handle(PATH, "org.freedesktop.DBus.Properties", "Get", (m) => (m.body[1] === "version" ? { signature: "v", body: [new Variant("u", 1)] } : { error: "org.freedesktop.DBus.Error.UnknownProperty" }));
  c.handle(PATH, "org.freedesktop.DBus.Properties", "GetAll", () => ({ signature: "a{sv}", body: [{ version: new Variant("u", 1) }] }));
  c.handle(PATH, IMPL, "CreateSession", (m) => {
    const [, session, appId] = m.body as [string, string, string];
    state.sessions.push({ handle: session, appId, shortcuts: [] });
    state.log.push(`session ${session} for "${appId}"`);
    c.handle(session, "org.freedesktop.impl.portal.Session", "Close", () => {
      state.sessions = state.sessions.filter((s) => s.handle !== session);
      state.log.push(`closed ${session}`);
      return {};
    });
    return { signature: "ua{sv}", body: [0, { session_handle: new Variant("s", session) }] };
  });
  c.handle(PATH, IMPL, "BindShortcuts", (m) => {
    const [, session, list] = m.body as [string, string, [string, Record<string, unknown>][]];
    const s = state.sessions.find((x) => x.handle === session);
    if (s) s.shortcuts = list.map(([id]) => id);
    state.log.push(`bind ${list.map(([id, p]) => `${id} (${String(unwrap(p.preferred_trigger) ?? "")})`).join(", ")}`);
    const out = list.map(([id, p]) => [id, { description: new Variant("s", String(unwrap(p.description) ?? id)), trigger_description: new Variant("s", String(unwrap(p.preferred_trigger) ?? "")) }]);
    return { signature: "ua{sv}", body: [0, { shortcuts: new Variant("a(sa{sv})", out) }] };
  });
  c.handle(PATH, IMPL, "ListShortcuts", (m) => {
    const s = state.sessions.find((x) => x.handle === m.body[1]);
    return { signature: "ua{sv}", body: [0, { shortcuts: new Variant("a(sa{sv})", (s?.shortcuts ?? []).map((id) => [id, { description: new Variant("s", id), trigger_description: new Variant("s", "") }])) }] };
  });
  if (!(await c.requestName(FAKE_BACKEND))) throw new Error(`could not own ${FAKE_BACKEND}`);
  return state;
}

/** Waits until a name has an owner on the bus (the portal started). */
export async function waitForName(name: string, ms = 10_000, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  const c = await DBusConnection.session(env);
  try {
    for (const end = Date.now() + ms; Date.now() < end; ) {
      const [has] = await c.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "NameHasOwner", signature: "s", body: [name] });
      if (has === true) return true;
      await Bun.sleep(100);
    }
    return false;
  } finally {
    c.close();
  }
}

/** xdg-desktop-portal's own executable, where distributions put it. */
export function portalExecutable(): string | undefined {
  for (const p of ["/usr/libexec/xdg-desktop-portal", "/usr/lib/xdg-desktop-portal", "/usr/lib/x86_64-linux-gnu/xdg-desktop-portal"]) if (Bun.file(p).size > 0) return p;
  return undefined;
}
