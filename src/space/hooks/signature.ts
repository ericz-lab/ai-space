import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { HookForm } from "./types.ts";

/**
 * The two forms of a signed request (docs/hooks.md#signed-requests): Standard Webhooks 1.0 and GitHub's
 * `X-Hub-Signature-256`. Both are HMAC-SHA256 over the body's bytes as they came, never over parsed JSON.
 */

const PREFIX = "whsec_";
/** The spec allows 24 to 64 bytes. */
const SECRET_BYTES = 32;
/** More signatures than a sender in the middle of a rotation has any use for. */
const MAX_SIGNATURES = 8;

/** A new secret as the sender wants it: `whsec_<base64>`, or for GitHub the text itself is the key. */
export function newSecret(form: HookForm): string {
  const bytes = randomBytes(SECRET_BYTES);
  return form === "standard" ? `${PREFIX}${bytes.toString("base64")}` : bytes.toString("hex");
}

/** What a request says of itself; `keys` are what mark it as taken, so it does nothing a second time. */
export type Signed = { delivery?: string; keys: string[]; at?: number };

/**
 * The signed request, or undefined when it is not signed with this secret. The comparison is made whatever the request
 * lacks, over digests of one length, so the time it takes says nothing of what was wrong.
 */
export function verify(form: HookForm, secret: string, headers: Headers, body: Uint8Array): Signed | undefined {
  return form === "standard" ? standard(secret, headers, body) : github(secret, headers, body);
}

function standard(secret: string, headers: Headers, body: Uint8Array): Signed | undefined {
  const id = headers.get("webhook-id") ?? "", stamp = headers.get("webhook-timestamp") ?? "";
  const key = Buffer.from(secret.slice(PREFIX.length), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${stamp}.`).update(body).digest();
  let ok = false;
  for (const given of (headers.get("webhook-signature") ?? "").split(" ").slice(0, MAX_SIGNATURES)) {
    if (same(given.startsWith("v1,") ? Buffer.from(given.slice(3), "base64") : Buffer.alloc(0), expected)) ok = true;
  }
  // The signed text is joined by dots, so an id with one could be cut elsewhere and mean another request.
  if (!ok || !id || id.length > 200 || id.includes(".") || !/^\d{1,12}$/.test(stamp)) return undefined;
  return { delivery: id, keys: [`id:${id}`], at: Number(stamp) * 1000 };
}

function github(secret: string, headers: Headers, body: Uint8Array): Signed | undefined {
  const given = /^sha256=([0-9a-f]{64})$/i.exec(headers.get("x-hub-signature-256") ?? "")?.[1] ?? "";
  const expected = createHmac("sha256", secret).update(body).digest();
  if (!same(Buffer.from(given, "hex"), expected)) return undefined;
  const id = (headers.get("x-github-delivery") ?? "").slice(0, 200);
  // The delivery id is outside the signature: a copied request could carry a new one, so the signature counts as well.
  return { ...(id ? { delivery: id } : {}), keys: [...(id ? [`id:${id}`] : []), `body:${expected.toString("base64url")}`] };
}

/** Equal bytes, in constant time; a length other than the digest's is compared against itself and refused. */
function same(given: Buffer, expected: Buffer): boolean {
  const fits = given.length === expected.length;
  return timingSafeEqual(fits ? given : expected, expected) && fits;
}
