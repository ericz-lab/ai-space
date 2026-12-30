/**
 * The server name of a TLS ClientHello, read without taking part in the handshake: all the relay learns of a
 * connection. "more" while the message is not complete, undefined when it is no ClientHello or names nobody.
 */
export function serverName(bytes: Uint8Array): string | "more" | undefined {
  // The handshake message may be cut over several TLS records: join their payloads first.
  const parts: Uint8Array[] = [];
  let at = 0, have = 0, need = Infinity;
  while (have < need) {
    if (bytes.length < at + 5) return bytes.length > at && bytes[at] !== 0x16 ? undefined : "more";
    if (bytes[at] !== 0x16 || bytes[at + 1] !== 3) return undefined;
    const length = (bytes[at + 3]! << 8) | bytes[at + 4]!;
    if (length === 0 || length > 16_640) return undefined;
    const end = Math.min(bytes.length, at + 5 + length);
    parts.push(bytes.subarray(at + 5, end));
    have += end - at - 5;
    if (need === Infinity && have >= 4) {
      const head = Buffer.concat(parts);
      if (head[0] !== 1) return undefined;
      need = 4 + ((head[1]! << 16) | (head[2]! << 8) | head[3]!);
      if (need > 32_768) return undefined;
    }
    if (have >= need) break;
    if (end < at + 5 + length) return "more";
    at = end;
  }
  const m = Buffer.concat(parts).subarray(0, need);
  try {
    let p = 4 + 2 + 32;
    p += 1 + m.readUInt8(p); // session id
    p += 2 + m.readUInt16BE(p); // cipher suites
    p += 1 + m.readUInt8(p); // compression
    const end = p + 2 + m.readUInt16BE(p);
    p += 2;
    if (end > m.length) return undefined;
    while (p + 4 <= end) {
      const type = m.readUInt16BE(p), size = m.readUInt16BE(p + 2);
      p += 4;
      if (type === 0) {
        if (m.readUInt8(p + 2) !== 0) return undefined;
        const length = m.readUInt16BE(p + 3);
        const name = m.toString("latin1", p + 5, p + 5 + length).toLowerCase();
        return p + 5 + length <= end && /^[a-z0-9.-]{1,253}$/.test(name) ? name : undefined;
      }
      p += size;
    }
  } catch { /* cut short */ }
  return undefined;
}
