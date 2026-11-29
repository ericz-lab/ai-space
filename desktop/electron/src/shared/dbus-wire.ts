/**
 * The D-Bus wire format (https://dbus.freedesktop.org/doc/dbus-specification.html#message-protocol),
 * as much of it as the desktop client needs to talk to xdg-desktop-portal (src/main/linux/): the
 * messages, their headers and bodies in little-endian, every basic and container type, no Unix file
 * descriptors. Pure: src/main/linux/dbus.ts carries the bytes over the session bus's socket and the
 * tests check the encoding against the specification's own examples.
 *
 * Values: numbers for the integer types up to 32 bits and for doubles, bigint for `x` and `t`,
 * strings for `s`, `o` and `g`, booleans for `b`, arrays for `a…`, arrays for structs, objects (or
 * [key, value] pairs) for dictionaries `a{…}`, and `Variant` for `v` (read back as a Variant too).
 */

export class Variant {
  constructor(
    readonly sig: string,
    readonly value: unknown,
  ) {}
}

export const enum MessageType {
  MethodCall = 1,
  MethodReturn = 2,
  Error = 3,
  Signal = 4,
}

export type Message = {
  type: MessageType;
  flags: number;
  serial: number;
  path?: string;
  interface?: string;
  member?: string;
  errorName?: string;
  replySerial?: number;
  destination?: string;
  sender?: string;
  signature?: string;
  body: unknown[];
};

/** Flag: the caller wants no reply. */
export const NO_REPLY_EXPECTED = 0x1;

// ---------------------------------------------------------------- signatures

/** The complete types of a signature, one string each ("a{sv}", "(sa{sv})", "u"). */
export function splitSignature(sig: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < sig.length) {
    const end = completeType(sig, i);
    out.push(sig.slice(i, end));
    i = end;
  }
  return out;
}

function completeType(sig: string, i: number): number {
  const c = sig[i];
  if (c === undefined) throw new Error(`signature ended early: ${sig}`);
  if (c === "a") return completeType(sig, i + 1);
  if (c === "(" || c === "{") {
    const close = c === "(" ? ")" : "}";
    let j = i + 1;
    while (sig[j] !== close) {
      if (j >= sig.length) throw new Error(`unclosed ${c} in ${sig}`);
      j = completeType(sig, j);
    }
    return j + 1;
  }
  if ("ybnqiuxtdsogvh".includes(c)) return i + 1;
  throw new Error(`unknown type ${c} in ${sig}`);
}

function alignOf(t: string): number {
  switch (t[0]) {
    case "y":
    case "g":
    case "v":
      return 1;
    case "n":
    case "q":
      return 2;
    case "b":
    case "i":
    case "u":
    case "s":
    case "o":
    case "a":
    case "h":
      return 4;
    case "x":
    case "t":
    case "d":
    case "(":
    case "{":
      return 8;
  }
  throw new Error(`unknown type ${t}`);
}

// ---------------------------------------------------------------- writing

class Writer {
  private buf = new Uint8Array(256);
  private view = new DataView(this.buf.buffer);
  len = 0;

  private room(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  align(n: number): void {
    const pad = (n - (this.len % n)) % n;
    this.room(pad);
    for (let i = 0; i < pad; i++) this.buf[this.len++] = 0;
  }
  u8(v: number): void {
    this.room(1);
    this.buf[this.len++] = v & 0xff;
  }
  u32At(at: number, v: number): void {
    this.view.setUint32(at, v, true);
  }
  bytes(b: Uint8Array): void {
    this.room(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  num(t: string, v: unknown): void {
    this.align(alignOf(t));
    this.room(8);
    const at = this.len;
    const n = typeof v === "bigint" ? v : typeof v === "boolean" ? (v ? 1 : 0) : Number(v);
    switch (t) {
      case "y":
        this.view.setUint8(at, Number(n));
        this.len += 1;
        return;
      case "b":
        this.view.setUint32(at, n ? 1 : 0, true);
        break;
      case "n":
        this.view.setInt16(at, Number(n), true);
        this.len += 2;
        return;
      case "q":
        this.view.setUint16(at, Number(n), true);
        this.len += 2;
        return;
      case "i":
        this.view.setInt32(at, Number(n), true);
        break;
      case "u":
      case "h":
        this.view.setUint32(at, Number(n), true);
        break;
      case "x":
        this.view.setBigInt64(at, BigInt(n), true);
        this.len += 8;
        return;
      case "t":
        this.view.setBigUint64(at, BigInt(n), true);
        this.len += 8;
        return;
      case "d":
        this.view.setFloat64(at, Number(n), true);
        this.len += 8;
        return;
    }
    this.len += 4;
  }
  get bytesOut(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function write(w: Writer, t: string, v: unknown): void {
  const c = t[0]!;
  switch (c) {
    case "s":
    case "o": {
      if (typeof v !== "string") throw new Error(`${t} wants a string, got ${typeof v}`);
      if (c === "o" && !isObjectPath(v)) throw new Error(`not an object path: ${v}`);
      const b = enc.encode(v);
      w.num("u", b.length);
      w.bytes(b);
      w.u8(0);
      return;
    }
    case "g": {
      if (typeof v !== "string") throw new Error("g wants a string");
      const b = enc.encode(v);
      w.u8(b.length);
      w.bytes(b);
      w.u8(0);
      return;
    }
    case "v": {
      if (!(v instanceof Variant)) throw new Error("v wants a Variant");
      write(w, "g", v.sig);
      write(w, v.sig, v.value);
      return;
    }
    case "a": {
      const elem = t.slice(1);
      w.align(4);
      const lenAt = w.len;
      w.num("u", 0);
      w.align(alignOf(elem));
      const start = w.len;
      if (elem[0] === "{") {
        const [k, val] = splitSignature(elem.slice(1, -1));
        const pairs = Array.isArray(v) ? (v as [unknown, unknown][]) : Object.entries((v ?? {}) as Record<string, unknown>);
        for (const [key, value] of pairs) {
          w.align(8);
          write(w, k!, key);
          write(w, val!, value);
        }
      } else {
        if (!Array.isArray(v)) throw new Error(`${t} wants an array`);
        for (const x of v) write(w, elem, x);
      }
      w.u32At(lenAt, w.len - start);
      return;
    }
    case "(": {
      if (!Array.isArray(v)) throw new Error(`${t} wants an array`);
      const parts = splitSignature(t.slice(1, -1));
      w.align(8);
      parts.forEach((p, i) => write(w, p, v[i]));
      return;
    }
    default:
      w.num(c, v);
  }
}

/** An object path: "/" or "/" followed by elements of [A-Za-z0-9_] separated by "/". */
export const isObjectPath = (s: string) => s === "/" || /^(\/[A-Za-z0-9_]+)+$/.test(s);

const FIELD = { path: 1, interface: 2, member: 3, errorName: 4, replySerial: 5, destination: 6, sender: 7, signature: 8 } as const;
const FIELD_SIG: Record<number, string> = { 1: "o", 2: "s", 3: "s", 4: "s", 5: "u", 6: "s", 7: "s", 8: "g", 9: "u" };

/** A message as its bytes on the wire. */
export function encodeMessage(m: Omit<Message, "body"> & { body?: unknown[] }): Uint8Array {
  const body = new Writer();
  const sig = m.signature ?? "";
  const types = splitSignature(sig);
  const values = m.body ?? [];
  if (types.length !== values.length) throw new Error(`body has ${values.length} values for signature "${sig}"`);
  types.forEach((t, i) => write(body, t, values[i]));
  const fields: [number, Variant][] = [];
  for (const [name, code] of Object.entries(FIELD) as [keyof typeof FIELD, number][]) {
    const v = name === "signature" ? (sig ? sig : undefined) : m[name];
    if (v !== undefined) fields.push([code, new Variant(FIELD_SIG[code]!, v)]);
  }
  const h = new Writer();
  h.u8(0x6c); // 'l': little-endian
  h.u8(m.type);
  h.u8(m.flags);
  h.u8(1); // protocol version
  h.num("u", body.len);
  h.num("u", m.serial);
  write(h, "a(yv)", fields);
  h.align(8);
  h.bytes(body.bytesOut);
  return h.bytesOut;
}

// ---------------------------------------------------------------- reading

class Reader {
  private readonly view: DataView;
  constructor(
    private readonly buf: Uint8Array,
    public at = 0,
    private readonly little = true,
  ) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  align(n: number): void {
    this.at += (n - (this.at % n)) % n;
  }
  need(n: number): void {
    if (this.at + n > this.buf.length) throw new Error("message too short");
  }
  num(t: string): number | bigint | boolean {
    this.align(alignOf(t));
    const at = this.at;
    const l = this.little;
    switch (t) {
      case "y":
        this.need(1);
        this.at += 1;
        return this.view.getUint8(at);
      case "b":
        this.need(4);
        this.at += 4;
        return this.view.getUint32(at, l) !== 0;
      case "n":
        this.need(2);
        this.at += 2;
        return this.view.getInt16(at, l);
      case "q":
        this.need(2);
        this.at += 2;
        return this.view.getUint16(at, l);
      case "i":
        this.need(4);
        this.at += 4;
        return this.view.getInt32(at, l);
      case "u":
      case "h":
        this.need(4);
        this.at += 4;
        return this.view.getUint32(at, l);
      case "x":
        this.need(8);
        this.at += 8;
        return this.view.getBigInt64(at, l);
      case "t":
        this.need(8);
        this.at += 8;
        return this.view.getBigUint64(at, l);
      case "d":
        this.need(8);
        this.at += 8;
        return this.view.getFloat64(at, l);
    }
    throw new Error(`unknown type ${t}`);
  }
  str(lenBytes: 1 | 4): string {
    const n = lenBytes === 1 ? (this.num("y") as number) : (this.num("u") as number);
    this.need(n + 1);
    const s = dec.decode(this.buf.subarray(this.at, this.at + n));
    this.at += n + 1;
    return s;
  }
}

function read(r: Reader, t: string, depth = 0): unknown {
  if (depth > 64) throw new Error("nested too deeply");
  const c = t[0]!;
  switch (c) {
    case "s":
    case "o":
      return r.str(4);
    case "g":
      return r.str(1);
    case "v": {
      const sig = r.str(1);
      if (splitSignature(sig).length !== 1) throw new Error(`a variant of ${sig}`);
      return new Variant(sig, read(r, sig, depth + 1));
    }
    case "a": {
      const elem = t.slice(1);
      const n = r.num("u") as number;
      if (n > 64 * 1024 * 1024) throw new Error("array too long");
      r.align(alignOf(elem));
      const end = r.at + n;
      r.need(n);
      if (elem[0] === "{") {
        const [k, val] = splitSignature(elem.slice(1, -1));
        const out: Record<string, unknown> = {};
        while (r.at < end) {
          r.align(8);
          const key = read(r, k!, depth + 1);
          out[String(key)] = read(r, val!, depth + 1);
        }
        return out;
      }
      const out: unknown[] = [];
      while (r.at < end) out.push(read(r, elem, depth + 1));
      return out;
    }
    case "(": {
      r.align(8);
      return splitSignature(t.slice(1, -1)).map((p) => read(r, p, depth + 1));
    }
    default:
      return r.num(c);
  }
}

/** The length of the whole message that starts `buf`, once its fixed header is in (16 bytes); else undefined. */
export function messageLength(buf: Uint8Array): number | undefined {
  if (buf.length < 16) return undefined;
  const little = buf[0] === 0x6c;
  if (!little && buf[0] !== 0x42) throw new Error("not a D-Bus message");
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const bodyLen = v.getUint32(4, little);
  const fieldsLen = v.getUint32(12, little);
  const headerEnd = 16 + fieldsLen;
  return headerEnd + ((8 - (headerEnd % 8)) % 8) + bodyLen;
}

/** One whole message from its bytes (either byte order). */
export function decodeMessage(buf: Uint8Array): Message {
  const little = buf[0] === 0x6c;
  const r = new Reader(buf, 0, little);
  r.at = 1;
  const type = r.num("y") as number;
  const flags = r.num("y") as number;
  r.num("y");
  const bodyLen = r.num("u") as number;
  const serial = r.num("u") as number;
  const fields = read(r, "a(yv)") as [number, Variant][];
  r.align(8);
  const m: Message = { type, flags, serial, body: [] };
  for (const [code, v] of fields) {
    const val = v.value;
    if (code === 1) m.path = val as string;
    else if (code === 2) m.interface = val as string;
    else if (code === 3) m.member = val as string;
    else if (code === 4) m.errorName = val as string;
    else if (code === 5) m.replySerial = val as number;
    else if (code === 6) m.destination = val as string;
    else if (code === 7) m.sender = val as string;
    else if (code === 8) m.signature = val as string;
  }
  const bodyStart = r.at;
  if (bodyStart + bodyLen > buf.length) throw new Error("message too short");
  if (m.signature) {
    const body = new Reader(buf.subarray(0, bodyStart + bodyLen), bodyStart, little);
    // Alignment in the body counts from the message's start, as the header's does.
    m.body = splitSignature(m.signature).map((t) => read(body, t));
  }
  return m;
}

/** A variant's value, or the value itself. */
export const unwrap = (v: unknown): unknown => (v instanceof Variant ? v.value : v);

// ---------------------------------------------------------------- the bus's address and the sign-in

/** The first `unix:` address of a bus address list (`unix:path=…` or `unix:abstract=…`) as a socket path; abstract names start with "\0". */
export function socketPath(address: string | undefined): string | undefined {
  if (!address) return undefined;
  for (const one of address.split(";")) {
    const m = /^unix:(.*)$/.exec(one.trim());
    if (!m) continue;
    const kv = Object.fromEntries(m[1]!.split(",").map((p) => [p.slice(0, p.indexOf("=")), unescapeAddress(p.slice(p.indexOf("=") + 1))]));
    if (kv.path) return kv.path;
    if (kv.abstract) return `\0${kv.abstract}`;
  }
  return undefined;
}

const unescapeAddress = (s: string) => s.replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));

/** The EXTERNAL sign-in's first line: the user id as hex of its decimal digits. */
export const authExternal = (uid: number) => `\0AUTH EXTERNAL ${[...String(uid)].map((c) => c.charCodeAt(0).toString(16)).join("")}\r\n`;

/** A unique bus name as it appears in a portal request's path (`:1.42` → `1_42`). */
export const senderToken = (unique: string) => unique.replace(/^:/, "").replace(/\./g, "_");
