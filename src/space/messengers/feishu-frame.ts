/**
 * The frames of Feishu's long connection: one protobuf message, `Frame`, as its SDK defines it.
 *
 *   SeqID 1 uint64 · LogID 2 uint64 · service 3 int32 · method 4 int32 · headers 5 repeated { key 1, value 2 }
 *   payload_encoding 6 string · payload_type 7 string · payload 8 bytes · LogIDNew 9 string
 *
 * Fields it does not know are skipped. Pure.
 */

export type Frame = { seq: bigint; log: bigint; service: number; method: number; headers: [key: string, value: string][]; encoding?: string; type?: string; payload?: Uint8Array; logNew?: string };

/** `method`: 0 keeps the connection, 1 carries an event. */
export const CONTROL = 0;
export const DATA = 1;

export const headerOf = (f: Frame, key: string): string | undefined => f.headers.find(([k]) => k === key)?.[1];

const text = new TextEncoder();

export function encodeFrame(f: Frame): Uint8Array {
  const out: number[] = [];
  const varint = (n: bigint) => {
    for (; n > 127n; n >>= 7n) out.push(Number(n & 127n) | 128);
    out.push(Number(n));
  };
  const number = (field: number, n: bigint) => { varint(BigInt(field << 3)); varint(BigInt.asUintN(64, n)); };
  const bytes = (field: number, b: Uint8Array) => {
    varint(BigInt((field << 3) | 2));
    varint(BigInt(b.length));
    for (const x of b) out.push(x);
  };
  number(1, f.seq);
  number(2, f.log);
  number(3, BigInt(f.service));
  number(4, BigInt(f.method));
  for (const [k, v] of f.headers) {
    const key = text.encode(k), value = text.encode(v);
    // A key and a value are short: their length is one or two bytes, which `lengthOf` writes.
    bytes(5, Uint8Array.from([10, ...lengthOf(key.length), ...key, 18, ...lengthOf(value.length), ...value]));
  }
  if (f.encoding !== undefined) bytes(6, text.encode(f.encoding));
  if (f.type !== undefined) bytes(7, text.encode(f.type));
  if (f.payload !== undefined) bytes(8, f.payload);
  if (f.logNew !== undefined) bytes(9, text.encode(f.logNew));
  return Uint8Array.from(out);
}

function lengthOf(n: number): number[] {
  const out: number[] = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  return [...out, n];
}

/** Throws for bytes that are no frame. */
export function decodeFrame(buf: Uint8Array): Frame {
  const f: Frame = { seq: 0n, log: 0n, service: 0, method: 0, headers: [] };
  for (const [field, value] of fieldsOf(buf)) {
    if (typeof value === "bigint") {
      if (field === 1) f.seq = value;
      else if (field === 2) f.log = value;
      else if (field === 3) f.service = Number(BigInt.asIntN(32, value));
      else if (field === 4) f.method = Number(BigInt.asIntN(32, value));
    } else if (field === 5) {
      let key = "", val = "";
      for (const [k, v] of fieldsOf(value)) if (typeof v !== "bigint") k === 1 ? (key = str(v)) : k === 2 && (val = str(v));
      f.headers.push([key, val]);
    } else if (field === 6) f.encoding = str(value);
    else if (field === 7) f.type = str(value);
    else if (field === 8) f.payload = value;
    else if (field === 9) f.logNew = str(value);
  }
  return f;
}

const str = (b: Uint8Array) => new TextDecoder().decode(b);

function* fieldsOf(buf: Uint8Array): Generator<[field: number, value: bigint | Uint8Array]> {
  let at = 0;
  const varint = (): bigint => {
    let n = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const b = buf[at++];
      if (b === undefined) break;
      n |= BigInt(b & 127) << shift;
      if (b < 128) return BigInt.asUintN(64, n);
    }
    throw new Error("not a frame: a number does not end");
  };
  const take = (n: number): Uint8Array => {
    if (n > buf.length - at) throw new Error("not a frame: it is cut off");
    at += n;
    return buf.slice(at - n, at);
  };
  while (at < buf.length) {
    const tag = Number(varint());
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) yield [field, varint()];
    else if (wire === 2) yield [field, take(Number(varint()))];
    else if (wire === 1) take(8);
    else if (wire === 5) take(4);
    else throw new Error(`not a frame: field ${field} of kind ${wire}`);
  }
}
