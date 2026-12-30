import type { RemoteState } from "./service.ts";

/**
 * Why a Space cannot be reached from outside yet, as one word that the settings page and `space remote` have sentences
 * for (docs/remote.md#when-it-does-not-work). Shared with the page, so nothing here reads the machine.
 */

/** What this machine finds when the relay did not answer for a while: no name server, or a name and no way to it. */
export type Apart = "offline" | "blocked";

/**
 * What a relay says when it does not take a Space: it is not on its list, or `barred` from it; it has no place; too many
 * new Spaces came from this network today; or new ones are let in one by one and this one's turn has not come.
 */
type Refused = "not-allowed" | "barred" | "full" | "address" | "wait";
const REFUSED: Record<string, Refused> = { "not-allowed": "not-allowed", blocked: "barred", full: "full", address: "address", wait: "wait" };

/** What the Space's link says of the relay's `{txt:"wait"}`. */
export const NO_CERTIFICATE = "the relay has no certificate to give this week";

/** `refused`: the relay said no in a word this version does not know. `none-left`: the relay has given out the week's certificates. `certificate`: the authority said no for any other reason. */
export type RemoteTrouble = Apart | Refused | "refused" | "rate-limit" | "none-left" | "authority" | "certificate";

/** Undefined while it is still being tried for the first time, and once it is ready, off or not offered here. */
export function troubleOf(v: { state: RemoteState; problem?: string | undefined; refusal?: string | undefined; apart?: Apart | undefined }): RemoteTrouble | undefined {
  if (v.state === "connecting") return v.apart;
  if (v.state === "refused") return REFUSED[v.refusal ?? ""] ?? "refused";
  if (v.state !== "certificate" || !v.problem) return undefined;
  if (v.problem === NO_CERTIFICATE) return "none-left";
  if (/\b429\b|rate.?limit|too many/i.test(v.problem)) return "rate-limit";
  // It answered and said no, or found the proof wrong; anything else is the way to it.
  return /^the certificate authority (refused|found|gave|offers)|^the relay did not take/.test(v.problem) ? "certificate" : "authority";
}
