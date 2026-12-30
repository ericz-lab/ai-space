/**
 * Adding a Space by the link of its Settings › Connect a device (docs/remote.md#pairing):
 * `https://<name>.<relay>/pair#<code>`. The rules are the iPhone's
 * (mobile/ios/AISpace/Core/Pairing.swift). The code lets one device ask to be let in, so neither it
 * nor the link is ever written to a log, an error or the window's state: a refusal names no part of
 * it. Pure.
 */
import { origin, parseUrl } from "./url.ts";

export type PairingLink = {
  /** The Space's address, `https://<name>.<relay>/`. */
  space: string;
  host: string;
  code: string;
};

/**
 * `other`: not a link that connects a device; `insecure`: such a link, but not over https;
 * `incomplete`: its code is missing or cut off.
 */
export type LinkRefusal = "other" | "insecure" | "incomplete";

/** 32 to 64 characters of base64url: what a code is, and what a claim has to be (src/space/remote/pairing.ts). */
const SECRET = /^[A-Za-z0-9_-]{32,64}$/;
/** Plain letters, digits, `-` and dots, so a name cannot look like another one's. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const isHostName = (host: string) => host.length <= 253 && host.includes(".") && host.split(".").every((l) => LABEL.test(l));

export function readPairingLink(input: string): { link: PairingLink } | { refusal: LinkRefusal } {
  const text = input.trim();
  const u = text.length <= 500 && /^[\x21-\x7e]+$/.test(text) ? parseUrl(text) : undefined;
  if (!u || (u.scheme !== "https" && u.scheme !== "http") || u.path !== "/pair" || u.userinfo !== undefined || text.includes("?") || !isHostName(u.host) || u.port === 0) return { refusal: "other" };
  if (u.scheme !== "https") return { refusal: "insecure" };
  if (!SECRET.test(u.fragment)) return { refusal: "incomplete" };
  return { link: { space: `${origin(text)}/`, host: u.host, code: u.fragment } };
}

/** Whether what was typed where an address goes is meant as such a link, so that a bad one is said to be one and not opened as an address. */
export function meantAsPairing(input: string): boolean {
  const r = readPairingLink(input);
  return "link" in r || r.refusal !== "other" || /\/pair\/?#/.test(input);
}

/** The secret this client makes up for one pairing: from the moment it hands the code in, only this is answered. */
export const makeClaim = (random = crypto.getRandomValues(new Uint8Array(33))): string => btoa(String.fromCharCode(...random)).replaceAll("+", "-").replaceAll("/", "_");

/** Where a pairing stands, as the window shows it. */
export type PairingState =
  | { kind: "connecting" }
  /** The code was handed in; the person looks for this number on the computer and clicks Allow. */
  | { kind: "allow"; number: string }
  | { kind: "done" }
  | { kind: PairingEnd };
/**
 * `notKept`: Allow was clicked, but the credential did not come or could not be kept; `unreachable`:
 * nobody answered for a while (it goes on from there when asked to); `untrusted`: what answered is not
 * the Space the link names, its certificate does not say so; `notASpace`: it does not pair devices.
 */
export type PairingEnd = "notKept" | "refused" | "expired" | "unreachable" | "untrusted" | "notASpace";

/** What the Space answered to `/pair/claim` or `/pair/wait` (src/space/remote/entry.ts `pair`); `away`: no word on the pairing, for the moment. */
export type PairingAnswer = { kind: "number"; number: string } | { kind: "waiting" | "approved" | "refused" | "over" | "away" | "other" };

/** The way to the Space, or the Space itself, is away for the moment. */
const isAway = (status: number) => status >= 500 || status === 408 || status === 425 || status === 429;

function said(status: number, body: string): Record<string, unknown> | null {
  if (status !== 200) return null;
  try {
    const o: unknown = JSON.parse(body);
    return typeof o === "object" && o !== null && "ok" in o && o.ok === true ? { ...o } : null;
  } catch {
    return null;
  }
}

export function claimAnswer(status: number, body: string): PairingAnswer {
  if (status === 410) return { kind: "over" };
  if (isAway(status)) return { kind: "away" };
  const number = said(status, body)?.number;
  return typeof number === "string" && /^\d{4}$/.test(number) ? { kind: "number", number } : { kind: "other" };
}

const WAITS: Record<string, "waiting" | "approved" | "refused" | "over"> = { claimed: "waiting", approved: "approved", refused: "refused", expired: "over" };

export function waitAnswer(status: number, body: string): PairingAnswer {
  if (isAway(status)) return { kind: "away" };
  const state = said(status, body)?.state;
  return { kind: (typeof state === "string" && Object.hasOwn(WAITS, state) && WAITS[state]) || "other" };
}

/** The cookie by which a Space's remote entry knows a device it let in (src/space/remote/entry.ts). */
export const CREDENTIAL = "__Host-space_device";

export type Credential = { value: string; /** When it ends, in seconds since 1970. */ until: number };

/**
 * The credential among an answer's `Set-Cookie` lines: only that name, only for this host as a whole,
 * over https and out of a page's reach, as the entry sends it. Anything else is none.
 */
export function readCredential(lines: readonly string[], now: number): Credential | null {
  for (const line of lines) {
    const [pair = "", ...rest] = line.split(";").map((p) => p.trim());
    const eq = pair.indexOf("=");
    if (pair.slice(0, eq) !== CREDENTIAL) continue;
    const at = new Map(rest.map((p) => [(p.split("=")[0] ?? "").toLowerCase(), p.includes("=") ? p.slice(p.indexOf("=") + 1) : ""] as const));
    const value = pair.slice(eq + 1);
    const age = Number(at.get("max-age"));
    if (!/^[\w.~+/=-]{16,4096}$/.test(value) || !at.has("secure") || !at.has("httponly") || at.get("path") !== "/" || at.has("domain") || !(age > 0)) return null;
    return { value, until: Math.floor(now / 1000) + age };
  }
  return null;
}
