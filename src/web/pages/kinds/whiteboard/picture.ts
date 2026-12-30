/**
 * The file name a picture gets on a board: `images/` and the first 16 hex digits of its SHA-256, so the
 * same picture is one file however often it is put there; null for a type a page does not show.
 *
 * `crypto.subtle` exists only in a secure context (https, localhost), and a Space is also opened over
 * plain http on a LAN address: there `sha256` gives the same digest.
 */
const TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg", "image/avif": "avif" };

export async function pictureFile(f: Blob, subtle: Pick<SubtleCrypto, "digest"> | undefined = globalThis.crypto.subtle): Promise<string | null> {
  const ext = TYPES[f.type];
  if (!ext) return null;
  const bytes = await f.arrayBuffer();
  const sum = subtle ? new Uint8Array(await subtle.digest("SHA-256", bytes)) : sha256(new Uint8Array(bytes));
  return `images/${Array.from(sum.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("")}.${ext}`;
}

/** The first 32 bits of the fractional part of the primes' roots, which is how FIPS 180-4 defines its constants. */
const roots = (count: number, power: number) => {
  const out: number[] = [];
  for (let n = 2; out.length < count; n++) {
    if (out.length && Array.from({ length: Math.floor(Math.sqrt(n)) - 1 }, (_, i) => i + 2).some((d) => n % d === 0)) continue;
    out.push(((n ** power) % 1) * 2 ** 32 | 0);
  }
  return out;
};

/** SHA-256 (FIPS 180-4) of bytes in memory. */
export function sha256(data: Uint8Array): Uint8Array {
  const k = roots(64, 1 / 3);
  const h = Int32Array.from(roots(8, 1 / 2));
  const padded = new Uint8Array(Math.ceil((data.length + 9) / 64) * 64);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(data.length / 2 ** 29));
  view.setUint32(padded.length - 4, data.length * 8);
  const w = new Int32Array(64);
  const turn = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let at = 0; at < padded.length; at += 64) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) {
        w[i] = view.getInt32(at + i * 4);
        continue;
      }
      const a = w[i - 15]!, b = w[i - 2]!;
      w[i] = w[i - 16]! + (turn(a, 7) ^ turn(a, 18) ^ (a >>> 3)) + w[i - 7]! + (turn(b, 17) ^ turn(b, 19) ^ (b >>> 10));
    }
    let [a, b, c, d, e, f, g, last] = h as unknown as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const one = (last + (turn(e, 6) ^ turn(e, 11) ^ turn(e, 25)) + ((e & f) ^ (~e & g)) + k[i]! + w[i]!) | 0;
      const two = ((turn(a, 2) ^ turn(a, 13) ^ turn(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      last = g; g = f; f = e;
      e = (d + one) | 0;
      d = c; c = b; b = a;
      a = (one + two) | 0;
    }
    for (const [i, v] of [a, b, c, d, e, f, g, last].entries()) h[i] = h[i]! + v;
  }
  const out = new DataView(new ArrayBuffer(32));
  for (const [i, v] of h.entries()) out.setInt32(i * 4, v);
  return new Uint8Array(out.buffer);
}
