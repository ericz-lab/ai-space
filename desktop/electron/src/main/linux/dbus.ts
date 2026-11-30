/**
 * A small D-Bus connection over a Unix socket (the session bus), for xdg-desktop-portal
 * (src/main/linux/global-shortcuts.ts). It signs in with EXTERNAL (the socket's own credentials),
 * says Hello, makes method calls and waits for their answers, listens to signals through match
 * rules, and can answer calls made to it (the tests' and dev/fake-portal.ts's stand-in portal). The
 * bytes are src/shared/dbus-wire.ts's. It uses Node's `net` only, no Electron, so Bun's tests run it
 * against a real bus where one exists.
 */
import { connect, type Socket } from "node:net";
import { authExternal, decodeMessage, encodeMessage, type Message, MessageType, messageLength, NO_REPLY_EXPECTED, socketPath } from "../../shared/dbus-wire.ts";

export class DBusError extends Error {
  constructor(
    override readonly name: string,
    message: string,
  ) {
    super(message ? `${name}: ${message}` : name);
  }
}

export type CallOptions = { destination?: string; path: string; interface?: string; member: string; signature?: string; body?: unknown[]; timeoutMs?: number };
export type SignalMatch = { sender?: string; path?: string; interface?: string; member?: string };
export type MethodHandler = (m: Message) => { signature?: string; body?: unknown[] } | Promise<{ signature?: string; body?: unknown[] }> | { error: string; message?: string };

/** What the portal client needs of a bus: the tests give it one in memory. */
export interface Bus {
  readonly uniqueName: string;
  call(o: CallOptions): Promise<unknown[]>;
  /** Listens to the signals that match (also asks the bus for them); returns the way to stop. */
  onSignal(match: SignalMatch, fn: (m: Message) => void): Promise<() => void>;
  onClose(fn: (why: string) => void): void;
  close(): void;
}

const matchRule = (m: SignalMatch) =>
  ["type='signal'", m.sender && `sender='${m.sender}'`, m.path && `path='${m.path}'`, m.interface && `interface='${m.interface}'`, m.member && `member='${m.member}'`].filter(Boolean).join(",");

const matches = (m: SignalMatch, msg: Message) => (!m.path || m.path === msg.path) && (!m.interface || m.interface === msg.interface) && (!m.member || m.member === msg.member);

export class DBusConnection implements Bus {
  uniqueName = "";
  private serial = 0;
  private buf = new Uint8Array(0);
  private readonly pending = new Map<number, { resolve: (b: unknown[]) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly signals = new Set<{ match: SignalMatch; fn: (m: Message) => void }>();
  private readonly handlers = new Map<string, MethodHandler>();
  private readonly closers = new Set<(why: string) => void>();
  private closed = false;

  private constructor(private readonly socket: Socket) {}

  /** The session bus of `DBUS_SESSION_BUS_ADDRESS`, signed in and named. */
  static async session(env: Record<string, string | undefined> = process.env, timeoutMs = 3000): Promise<DBusConnection> {
    const path = socketPath(env.DBUS_SESSION_BUS_ADDRESS);
    if (!path) throw new DBusError("NoAddress", "DBUS_SESSION_BUS_ADDRESS has no unix socket");
    return DBusConnection.open(path, timeoutMs);
  }

  static async open(path: string, timeoutMs = 3000): Promise<DBusConnection> {
    const socket = connect({ path });
    const c = new DBusConnection(socket);
    await c.handshake(timeoutMs);
    return c;
  }

  private handshake(timeoutMs: number): Promise<void> {
    const s = this.socket;
    return new Promise<void>((resolve, reject) => {
      let text = "";
      const timer = setTimeout(() => fail(new DBusError("Timeout", "the bus did not answer the sign-in")), timeoutMs);
      const fail = (e: Error) => {
        clearTimeout(timer);
        s.removeAllListeners("data");
        s.destroy();
        reject(e);
      };
      s.once("error", (e) => fail(e));
      s.once("connect", () => s.write(authExternal(process.getuid?.() ?? 0)));
      const onAuth = (chunk: Buffer) => {
        text += chunk.toString("latin1");
        if (!text.includes("\r\n")) return;
        s.removeListener("data", onAuth);
        if (!text.startsWith("OK ")) return fail(new DBusError("AuthFailed", text.trim()));
        s.write("BEGIN\r\n");
        s.on("data", (d: Buffer) => this.data(d));
        s.on("close", () => this.shut("the bus closed the connection"));
        s.on("error", (e) => this.shut(e.message));
        this.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "Hello", timeoutMs }).then(
          ([name]) => {
            clearTimeout(timer);
            this.uniqueName = String(name);
            resolve();
          },
          (e: Error) => fail(e),
        );
      };
      s.on("data", onAuth);
    });
  }

  private send(m: Parameters<typeof encodeMessage>[0]): void {
    if (this.closed) throw new DBusError("Disconnected", "the connection is closed");
    this.socket.write(encodeMessage(m));
  }

  call(o: CallOptions): Promise<unknown[]> {
    const serial = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(serial);
        reject(new DBusError("Timeout", `${o.interface ?? ""}.${o.member} did not answer`));
      }, o.timeoutMs ?? 25_000);
      this.pending.set(serial, { resolve, reject, timer });
      try {
        this.send({ type: MessageType.MethodCall, flags: 0, serial, path: o.path, member: o.member, ...(o.interface ? { interface: o.interface } : {}), ...(o.destination ? { destination: o.destination } : {}), ...(o.signature ? { signature: o.signature } : {}), body: o.body ?? [] });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(serial);
        reject(e as Error);
      }
    });
  }

  async onSignal(match: SignalMatch, fn: (m: Message) => void): Promise<() => void> {
    const entry = { match, fn };
    this.signals.add(entry);
    const rule = matchRule(match);
    await this.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "AddMatch", signature: "s", body: [rule] });
    return () => {
      this.signals.delete(entry);
      if (!this.closed) void this.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "RemoveMatch", signature: "s", body: [rule] }).catch(() => {});
    };
  }

  /** Answers calls of `interface.member` made to `path` (a stand-in service). */
  handle(path: string, iface: string, member: string, fn: MethodHandler): void {
    this.handlers.set(`${path}\n${iface}\n${member}`, fn);
  }

  /** Asks the bus for a well-known name (a stand-in service). */
  async requestName(name: string): Promise<boolean> {
    const [r] = await this.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "RequestName", signature: "su", body: [name, 4] });
    return r === 1 || r === 4;
  }

  emit(path: string, iface: string, member: string, signature: string, body: unknown[], destination?: string): void {
    this.send({ type: MessageType.Signal, flags: NO_REPLY_EXPECTED, serial: ++this.serial, path, interface: iface, member, ...(destination ? { destination } : {}), ...(signature ? { signature } : {}), body });
  }

  onClose(fn: (why: string) => void): void {
    this.closers.add(fn);
  }

  close(): void {
    this.socket.end();
    this.shut("closed");
  }

  private shut(why: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new DBusError("Disconnected", why));
    }
    this.pending.clear();
    for (const fn of this.closers) fn(why);
    this.socket.destroy();
  }

  private data(chunk: Buffer): void {
    const next = new Uint8Array(this.buf.length + chunk.length);
    next.set(this.buf);
    next.set(chunk, this.buf.length);
    this.buf = next;
    for (;;) {
      let len: number | undefined;
      try {
        len = messageLength(this.buf);
      } catch (e) {
        return this.shut((e as Error).message);
      }
      if (len === undefined || this.buf.length < len) return;
      const one = this.buf.slice(0, len);
      this.buf = this.buf.slice(len);
      let m: Message;
      try {
        m = decodeMessage(one);
      } catch (e) {
        return this.shut(`unreadable message: ${(e as Error).message}`);
      }
      this.dispatch(m);
    }
  }

  private dispatch(m: Message): void {
    if (m.type === MessageType.MethodReturn || m.type === MessageType.Error) {
      const p = m.replySerial !== undefined ? this.pending.get(m.replySerial) : undefined;
      if (!p) return;
      this.pending.delete(m.replySerial!);
      clearTimeout(p.timer);
      if (m.type === MessageType.Error) p.reject(new DBusError(m.errorName ?? "Error", typeof m.body[0] === "string" ? m.body[0] : ""));
      else p.resolve(m.body);
      return;
    }
    if (m.type === MessageType.Signal) {
      for (const s of [...this.signals]) if (matches(s.match, m)) s.fn(m);
      return;
    }
    if (m.type === MessageType.MethodCall) void this.answer(m);
  }

  private async answer(m: Message): Promise<void> {
    const fn = this.handlers.get(`${m.path}\n${m.interface}\n${m.member}`);
    const reply = (r: { signature?: string; body?: unknown[] } | { error: string; message?: string }) => {
      if (m.flags & NO_REPLY_EXPECTED || !m.sender) return;
      if ("error" in r) this.send({ type: MessageType.Error, flags: NO_REPLY_EXPECTED, serial: ++this.serial, replySerial: m.serial, destination: m.sender, errorName: r.error, signature: "s", body: [r.message ?? ""] });
      else this.send({ type: MessageType.MethodReturn, flags: NO_REPLY_EXPECTED, serial: ++this.serial, replySerial: m.serial, destination: m.sender, ...(r.signature ? { signature: r.signature } : {}), body: r.body ?? [] });
    };
    if (!fn) return reply({ error: "org.freedesktop.DBus.Error.UnknownMethod", message: `no ${m.interface}.${m.member} at ${m.path}` });
    try {
      reply(await fn(m));
    } catch (e) {
      reply({ error: "org.freedesktop.DBus.Error.Failed", message: (e as Error).message });
    }
  }
}
