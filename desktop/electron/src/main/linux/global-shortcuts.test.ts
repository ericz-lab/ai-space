/**
 * The portal's shortcuts (global-shortcuts.ts, portal-keys.ts) against an in-memory stand-in of
 * xdg-desktop-portal's GlobalShortcuts, and the D-Bus wire format (src/shared/dbus-wire.ts) against
 * the specification's layout. dev/portal-check.ts runs the same client against the real portal on Linux.
 */
import { describe, expect, test } from "bun:test";
import { authExternal, decodeMessage, encodeMessage, type Message, MessageType, messageLength, senderToken, socketPath, splitSignature, unwrap, Variant } from "../../shared/dbus-wire.ts";
import type { HoldBinding } from "../voice-keys.ts";
import type { Bus, CallOptions, SignalMatch } from "./dbus.ts";
import { PORTAL, type PortalState, PortalShortcuts, triggersOf } from "./global-shortcuts.ts";
import { PortalKeys } from "./portal-keys.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the D-Bus wire format", () => {
  test("splits signatures into complete types", () => {
    expect(splitSignature("oa(sa{sv})sa{sv}")).toEqual(["o", "a(sa{sv})", "s", "a{sv}"]);
    expect(splitSignature("")).toEqual([]);
    expect(() => splitSignature("a(s")).toThrow();
  });

  test("a method call's bytes: header, fields aligned to 8, body", () => {
    const b = encodeMessage({ type: MessageType.MethodCall, flags: 0, serial: 1, path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "Hello", destination: "org.freedesktop.DBus" });
    expect([...b.slice(0, 4)]).toEqual([0x6c, 1, 0, 1]);
    expect(new DataView(b.buffer).getUint32(4, true)).toBe(0); // no body
    expect(new DataView(b.buffer).getUint32(8, true)).toBe(1);
    expect(b.length % 8).toBe(0);
    expect(messageLength(b)).toBe(b.length);
    const m = decodeMessage(b);
    expect(m).toMatchObject({ type: 1, serial: 1, path: "/org/freedesktop/DBus", member: "Hello", destination: "org.freedesktop.DBus", body: [] });
  });

  test("every type the portal uses goes there and back", () => {
    const body = ["/org/freedesktop/portal/desktop/session/1_7/t", [["note", { description: new Variant("s", "Spoken note"), preferred_trigger: new Variant("s", "CTRL+ALT+space") }]], "", { handle_token: new Variant("s", "tok"), n: new Variant("u", 7), big: new Variant("t", 123456789012345n), on: new Variant("b", true), d: new Variant("d", 0.5), y: new Variant("y", 9), q: new Variant("q", 65535), i: new Variant("i", -3), x: new Variant("x", -9n), ay: new Variant("ay", [1, 2, 3]), e: new Variant("as", []) }];
    const b = encodeMessage({ type: MessageType.MethodCall, flags: 0, serial: 42, path: PORTAL.path, interface: PORTAL.iface, member: "BindShortcuts", destination: PORTAL.name, signature: "oa(sa{sv})sa{sv}", body });
    const m = decodeMessage(b);
    expect(m.signature).toBe("oa(sa{sv})sa{sv}");
    expect(m.body[0]).toBe(body[0]);
    const list = m.body[1] as [string, Record<string, Variant>][];
    expect(list[0]![0]).toBe("note");
    expect(unwrap(list[0]![1].preferred_trigger)).toBe("CTRL+ALT+space");
    const opts = m.body[3] as Record<string, Variant>;
    expect(Object.fromEntries(Object.entries(opts).map(([k, v]) => [k, v.value]))).toEqual({ handle_token: "tok", n: 7, big: 123456789012345n, on: true, d: 0.5, y: 9, q: 65535, i: -3, x: -9n, ay: [1, 2, 3], e: [] });
  });

  test("a big-endian message reads too", () => {
    // The specification's own example layout, written by hand: 'B', signal, no flags, version 1, body 4 bytes, serial 3, one field (member "X").
    const fields = [3, 1, 0x73, 0, 0, 0, 0, 1, 0x58, 0]; // (yv): code 3, sig "s", len 1, "X\0"
    const head = [0x42, 4, 0, 1, 0, 0, 0, 4, 0, 0, 0, 3, 0, 0, 0, fields.length];
    const pad = (n: number) => Array((8 - (n % 8)) % 8).fill(0);
    const sigField = [8, 1, 0x67, 0, 1, 0x75, 0]; // signature "u"
    const all = [...fields, ...pad(fields.length), ...sigField];
    const bytes = [...head.slice(0, 12), 0, 0, 0, all.length, ...all, ...pad(16 + all.length), 0, 0, 1, 0];
    const m = decodeMessage(new Uint8Array(bytes));
    expect(m).toMatchObject({ type: 4, serial: 3, member: "X", signature: "u", body: [256] });
  });

  test("refuses what is not a message, an object path that is not one, too few values", () => {
    expect(() => messageLength(new Uint8Array(16).fill(1))).toThrow();
    expect(() => encodeMessage({ type: MessageType.MethodCall, flags: 0, serial: 1, path: "not/a/path", member: "M" })).toThrow();
    expect(() => encodeMessage({ type: MessageType.MethodCall, flags: 0, serial: 1, path: "/a", member: "M", signature: "ss", body: ["one"] })).toThrow();
  });

  test("the bus's address, the sign-in, a request path's sender", () => {
    expect(socketPath("unix:path=/run/user/1000/bus")).toBe("/run/user/1000/bus");
    expect(socketPath("unix:abstract=/tmp/dbus-XyZ,guid=0123")).toBe("\0/tmp/dbus-XyZ");
    expect(socketPath("tcp:host=x;unix:path=/a%20b")).toBe("/a b");
    expect(socketPath(undefined)).toBeUndefined();
    expect(authExternal(1000)).toBe("\0AUTH EXTERNAL 31303030\r\n");
    expect(senderToken(":1.42")).toBe("1_42");
  });
});

/** xdg-desktop-portal's GlobalShortcuts, in memory: answers each request through its Response signal. */
class FakePortal implements Bus {
  uniqueName = ":1.7";
  calls: CallOptions[] = [];
  signals: { match: SignalMatch; fn: (m: Message) => void }[] = [];
  closers: ((why: string) => void)[] = [];
  version = 2;
  createCode = 0;
  bindCode = 0;
  trigger = "Ctrl+Alt+Space";
  closed = false;
  session = "";

  async call(o: CallOptions): Promise<unknown[]> {
    this.calls.push(o);
    if (o.member === "Get") {
      if (!this.version) throw new Error("org.freedesktop.DBus.Error.UnknownInterface");
      return [new Variant("u", this.version)];
    }
    if (o.member === "Register" || o.member === "Close" || o.member === "ConfigureShortcuts") return [];
    const opts = o.body![o.member === "CreateSession" ? 0 : 3] as Record<string, Variant>;
    const handle = `${PORTAL.path}/request/${senderToken(this.uniqueName)}/${opts.handle_token!.value}`;
    setTimeout(() => {
      if (o.member === "CreateSession") {
        this.session = `${PORTAL.path}/session/1_7/${(o.body![0] as Record<string, Variant>).session_handle_token!.value}`;
        this.signal(handle, "org.freedesktop.portal.Request", "Response", [this.createCode, this.createCode ? {} : { session_handle: new Variant("s", this.session) }]);
      } else {
        const list = (o.body![1] as [string, Record<string, Variant>][]).map(([id]) => [id, { description: new Variant("s", id), trigger_description: new Variant("s", this.trigger) }]);
        this.signal(handle, "org.freedesktop.portal.Request", "Response", [this.bindCode, { shortcuts: new Variant("a(sa{sv})", list) }]);
      }
    }, 5);
    return [handle];
  }
  async onSignal(match: SignalMatch, fn: (m: Message) => void) {
    const e = { match, fn };
    this.signals.push(e);
    return () => (this.signals = this.signals.filter((x) => x !== e));
  }
  signal(path: string, iface: string, member: string, body: unknown[]): void {
    for (const s of [...this.signals]) if ((!s.match.path || s.match.path === path) && s.match.interface === iface && s.match.member === member) s.fn({ type: MessageType.Signal, flags: 0, serial: 1, path, interface: iface, member, body });
  }
  press(id: string, down: boolean, session = this.session): void {
    this.signal(PORTAL.path, PORTAL.iface, down ? "Activated" : "Deactivated", [session, id, 1000n, {}]);
  }
  onClose(fn: (why: string) => void): void {
    this.closers.push(fn);
  }
  close(): void {
    this.closed = true;
  }
}

describe("the portal's GlobalShortcuts", () => {
  const make = (fake: FakePortal, states: PortalState[] = [], keys: [string, boolean][] = []) =>
    new PortalShortcuts({ connect: async () => fake, log: () => {}, token: (() => { let n = 0; return () => `t${++n}`; })(), appId: "ai-space", onState: (s) => states.push(s), onKey: (id, down) => keys.push([id, down]) });

  test("a session, the shortcuts bound with their triggers, then presses and releases of its own session only", async () => {
    const fake = new FakePortal();
    const states: PortalState[] = [];
    const keys: [string, boolean][] = [];
    const p = make(fake, states, keys);
    const s = await p.start([{ id: "ai-space-note", description: "Spoken note", preferredTrigger: "CTRL+ALT+space" }]);
    expect(s).toEqual({ state: "bound", version: 2, triggers: { "ai-space-note": "Ctrl+Alt+Space" } });
    expect(fake.calls.map((c) => c.member)).toEqual(["Get", "Register", "CreateSession", "BindShortcuts"]);
    const bind = fake.calls[3]!;
    expect(bind.signature).toBe("oa(sa{sv})sa{sv}");
    expect(bind.body![0]).toBe(fake.session);
    expect(unwrap((bind.body![1] as [string, Record<string, Variant>][])[0]![1].preferred_trigger)).toBe("CTRL+ALT+space");
    fake.press("ai-space-note", true);
    fake.press("ai-space-note", false);
    fake.press("ai-space-note", true, "/org/freedesktop/portal/desktop/session/1_7/someone_else");
    expect(keys).toEqual([
      ["ai-space-note", true],
      ["ai-space-note", false],
    ]);
    expect(await p.configure()).toBe(true);
    p.stop();
    expect(fake.calls.at(-1)?.member).toBe("Close");
    expect(states.at(-1)).toEqual({ state: "off" });
    fake.press("ai-space-note", true);
    expect(keys.length).toBe(2);
  });

  test("no GlobalShortcuts on the portal, the person said no, the session closed", async () => {
    const none = new FakePortal();
    none.version = 0;
    expect(await make(none).start([{ id: "a", description: "a" }])).toMatchObject({ state: "unavailable", reason: "no-portal" });
    const no = new FakePortal();
    no.bindCode = 1;
    expect(await make(no).start([{ id: "a", description: "a" }])).toMatchObject({ state: "unavailable", reason: "refused" });
    await sleep(5);
    expect(no.closed).toBe(true);
    expect(no.calls.at(-1)?.member).toBe("Close");
    const closed = new FakePortal();
    const states: PortalState[] = [];
    const p = make(closed, states);
    await p.start([{ id: "a", description: "a" }]);
    closed.signal(closed.session, "org.freedesktop.portal.Session", "Closed", [{}]);
    expect(states.at(-1)).toMatchObject({ state: "unavailable", reason: "closed" });
    const nobus = new PortalShortcuts({ connect: async () => Promise.reject(new Error("no address")), log: () => {}, onState: () => {}, onKey: () => {} });
    expect(await nobus.start([{ id: "a", description: "a" }])).toMatchObject({ state: "unavailable", reason: "no-bus" });
  });

  test("version 1 has no page of its own; a trigger not yet picked is empty", async () => {
    const fake = new FakePortal();
    fake.version = 1;
    fake.trigger = "";
    const p = make(fake);
    expect(await p.start([{ id: "a", description: "a" }])).toEqual({ state: "bound", version: 1, triggers: { a: "" } });
    expect(await p.configure()).toBe(false);
    expect(triggersOf("junk", [{ id: "b", description: "" }])).toEqual({ b: "" });
  });
});

describe("the portal's shortcut as a held key", () => {
  const binding = (log: string[], id = "notes"): HoldBinding => ({ id, key: "rightAlt", start: () => log.push("start"), stop: () => log.push("stop"), cancel: () => log.push("cancel") });

  test("held past 0.25 s records and letting go sends; a tap does nothing; the system's press is seen", async () => {
    const fake = new FakePortal();
    const log: string[] = [];
    const seen: string[] = [];
    const k = new PortalKeys({ connect: async () => fake, log: () => {}, describe: (id) => (id === "notes" ? "Spoken note" : "Voice input"), onState: () => {}, onSeen: (id) => seen.push(id) });
    k.set([binding(log)]);
    await sleep(40);
    expect(k.state.state).toBe("bound");
    fake.press("ai-space-note", true);
    await sleep(320);
    fake.press("ai-space-note", false);
    expect(log).toEqual(["start", "stop"]);
    fake.press("ai-space-note", true);
    await sleep(60);
    fake.press("ai-space-note", false);
    await sleep(300);
    expect(log).toEqual(["start", "stop"]);
    expect(seen).toEqual(["notes", "notes"]);
    // The same keys again keep the session; none ends it.
    const creates = fake.calls.filter((c) => c.member === "CreateSession").length;
    k.set([binding(log)]);
    expect(fake.calls.filter((c) => c.member === "CreateSession").length).toBe(creates);
    k.dispose();
    expect(fake.calls.at(-1)?.member).toBe("Close");
  });

  test("a backend that never reports the release: the second press ends it; quick repeats do not", async () => {
    const fake = new FakePortal();
    const log: string[] = [];
    const k = new PortalKeys({ connect: async () => fake, log: () => {}, describe: () => "x", onState: () => {} });
    k.set([binding(log)]);
    await sleep(40);
    fake.press("ai-space-note", true);
    await sleep(30);
    fake.press("ai-space-note", true); // a repeat
    await sleep(300);
    expect(log).toEqual(["start"]);
    fake.press("ai-space-note", true);
    expect(log).toEqual(["start", "stop"]);
  });
});
