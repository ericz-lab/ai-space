/**
 * A fresh lowercase UUID v4 that names one submission, so the server answers a repeat of it (a retry
 * after a cut connection) with the first result instead of doing the work twice.
 *
 * `crypto.randomUUID` exists only in a secure context (https, localhost), and the panel is also opened
 * over plain http on a LAN address. `crypto.getRandomValues` exists in both, so the same shape is built
 * from it there: the orders and groups routes take any UUID, the package routes a lowercase v4.
 */
export function requestId(c: Pick<Crypto, "getRandomValues"> & { randomUUID?: () => string } = globalThis.crypto): string {
  if (typeof c.randomUUID === "function") return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40; // version 4
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const hex = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
