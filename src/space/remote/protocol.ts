import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";
import type { Duplex } from "node:stream";

/**
 * What a Space and the relay say to each other (docs/remote.md#the-relay). Everything runs over TLS to
 * `connect.<zone>`; each connection begins with one line of JSON:
 *
 * - `{hello:"control", key}`: the Space's one lasting connection. The relay answers `{challenge}`, the Space `{sig}`, the
 *   relay `{ok:true, host, port}`. From then on both send lines: the relay `{open:token}` for each visitor and `{ping:1}`,
 *   the Space `{txt:[…]}` (its certificate's DNS proof, answered `{txt:"ok"}`, or `{txt:"wait"}` when there is no
 *   certificate to be had now) and `{pong:1}`. A Space that may not come in is told why by a `Refusal`, at the door or
 *   later; a ping also says what it used (`Use`).
 * - `{hello:"data", token}`: one visitor's connection, dialled by the Space for an `open`. After the line the bytes are
 *   the visitor's own TLS, which the relay passes on and cannot read.
 *
 * A Space's name is made from its key, so nobody registers and nobody can take another's name.
 */

export type RelayAddress = { zone: string; port: number };
export const DEFAULT_RELAY: RelayAddress = { zone: "relay.ai-space.me", port: 8443 };

/** `SPACE_RELAY`: `zone` or `zone:port`. Undefined for a value that is neither. */
export function parseRelay(raw: string): RelayAddress | undefined {
  const m = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::(\d{1,5}))?$/.exec(raw.trim().toLowerCase());
  const port = m?.[2] === undefined ? 443 : Number(m[2]);
  return m && port > 0 && port < 65_536 ? { zone: m[1]!, port } : undefined;
}

/**
 * Why a relay does not take a Space (docs/remote.md#who-gets-a-place): it is not on the relay's list, or on the list of
 * the blocked; no place is left; too many new ones came from its address; or new ones are let in one by one, this one
 * about `at` (ISO). The Space asks again by itself, whatever the reason.
 */
export type Refusal = { error: "not-allowed" | "blocked" | "full" | "address" | "wait"; at?: string };

const REFUSED: Record<Refusal["error"], string> = {
  "not-allowed": "This relay takes only the Spaces on its list, and this one is not on it.",
  blocked: "Whoever runs this relay has blocked this Space.",
  full: "All places at this relay are taken. This Space asks again by itself.",
  address: "Too many new Spaces came to this relay from this network today. This Space asks again by itself.",
  wait: "This relay lets new Spaces in a few at a time, because only so many get a certificate each week. This Space is in the queue and asks again by itself.",
};
/** A refusal as a sentence; a reason this version does not know stays as the relay said it. */
export const refusalWords = (reason: string, at?: string): string => `${Object.hasOwn(REFUSED, reason) ? REFUSED[reason as Refusal["error"]] : reason}${at ? ` Its turn is about ${at.slice(0, 16).replace("T", " ")} UTC.` : ""}`;

/** What passed for a Space this month, and whether it is slowed down for the rest of it. */
export type Use = { bytes: number; of: number; slow: boolean; until: string };

export const CONNECT_LABEL = "connect";
/** The longest line either side takes. */
export const MAX_LINE = 4096;
export const PING_EVERY_MS = 25_000;
/** A control connection that said nothing for this long is gone. */
export const SILENT_MS = 70_000;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
/** 100 bits of the key's hash as one DNS label. */
export function spaceLabel(publicKeyDer: Uint8Array): string {
  const hash = createHash("sha256").update(publicKeyDer).digest();
  let out = "", bits = 0, value = 0;
  for (const byte of hash) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += BASE32[(value >> (bits - 5)) & 31]; bits -= 5; if (out.length === 20) return out; }
    value &= (1 << bits) - 1;
  }
  return out;
}
export const isSpaceLabel = (label: string): boolean => /^[a-z2-7]{20}$/.test(label);

/** What a Space signs to show that it holds its key; the relay's own name in it keeps an answer from being used at another relay. */
export const challengeText = (connectHost: string, nonce: string): Buffer => Buffer.from(`ai-space relay 1\n${connectHost}\n${nonce}`);

/** The Ed25519 public key in a hello, or undefined for anything else. */
export function helloKey(raw: unknown): { key: KeyObject; der: Buffer } | undefined {
  if (typeof raw !== "string" || raw.length > 200) return undefined;
  try {
    const der = Buffer.from(raw, "base64url");
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    return key.asymmetricKeyType === "ed25519" ? { key, der: key.export({ format: "der", type: "spki" }) } : undefined;
  } catch { return undefined; }
}

export function signedChallenge(key: KeyObject, connectHost: string, nonce: string, sig: unknown): boolean {
  if (typeof sig !== "string" || sig.length > 200) return false;
  try { return verify(null, challengeText(connectHost, nonce), key, Buffer.from(sig, "base64url")); } catch { return false; }
}

/** A line's JSON object, or undefined. */
export function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(line);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch { return undefined; }
}

export const sendLine = (to: Duplex, message: Record<string, unknown>): boolean => to.write(`${JSON.stringify(message)}\n`);

/** Reads lines until `stop` is called; what came after the last one taken is put back for the next reader. A line that is too long or no JSON object ends the connection. */
export function readLines(from: Duplex, onLine: (message: Record<string, unknown>) => void): { stop: () => void } {
  let held: Buffer = Buffer.alloc(0), stopped = false;
  const onData = (chunk: Buffer) => {
    held = held.length ? Buffer.concat([held, chunk]) : chunk;
    for (let i = held.indexOf(10); i >= 0 && !stopped; i = held.indexOf(10)) {
      const message = i <= MAX_LINE ? parseLine(held.subarray(0, i).toString("utf8")) : undefined;
      held = held.subarray(i + 1);
      if (!message) { from.destroy(); return; }
      onLine(message);
    }
    if (!stopped && held.length > MAX_LINE) from.destroy();
  };
  from.on("data", onData);
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      from.pause(); from.off("data", onData);
      // The handler that called `stop` is still inside `onData`: what it leaves is put back once it returned.
      queueMicrotask(() => { if (held.length && !from.destroyed) from.unshift(held); });
    },
  };
}
