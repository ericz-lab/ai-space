import { createHash, randomBytes, randomInt } from "node:crypto";

/**
 * Pairing a phone (docs/remote.md#pairing): a code shown on the computer as a QR code, taken once by whoever scans it
 * first, and then a click on the computer. Both screens show the same number, so a person sees which phone they let in.
 * Nothing here is kept: a restart ends every pairing not yet confirmed.
 */

export const PAIRING_MS = 5 * 60_000;
const MAX_OPEN = 8;
/** How long the credential can be asked for again: the answer that carried it may be lost on a phone's network. */
const AGAIN_MS = 60_000;

export type PairingState = "waiting" | "claimed" | "approved" | "refused" | "expired";
type Pairing = { id: string; codeHash: string; expires: number; state: Exclude<PairingState, "expired">; device?: string; number?: string; claimHash?: string; token?: string; tokenUntil?: number };
export type PairingView = { id: string; state: PairingState; expiresAt: string; device?: string; number?: string };

const CLAIM = /^[\w-]{32,64}$/;
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const secret = () => randomBytes(32).toString("base64url");

export class PairingBook {
  private readonly open = new Map<string, Pairing>();
  constructor(private readonly o: { /** Makes the device's credential, once it was let in. */ addDevice: (name: string) => string; now?: () => number }) {}
  private now(): number { return (this.o.now ?? Date.now)(); }

  start(): { id: string; code: string; expiresAt: string } {
    this.prune();
    // An older code still on some screen gives way to the new one.
    while (this.open.size >= MAX_OPEN) this.open.delete(this.open.keys().next().value!);
    const p: Pairing = { id: randomBytes(9).toString("base64url"), codeHash: "", expires: this.now() + PAIRING_MS, state: "waiting" };
    const code = secret();
    p.codeHash = hash(code);
    this.open.set(p.id, p);
    return { id: p.id, code, expiresAt: new Date(p.expires).toISOString() };
  }

  view(id: string): PairingView | undefined {
    const p = this.open.get(id);
    return p && { id, state: this.over(p) ? "expired" : p.state, expiresAt: new Date(p.expires).toISOString(), ...(p.device ? { device: p.device } : {}), ...(p.number ? { number: p.number } : {}) };
  }

  /**
   * A phone took the code with a secret it made up, its claim: the code is spent, and only that claim is answered from
   * here on. The same phone may ask again and gets the same number, since its network may lose an answer.
   */
  claim(code: string, claim: string, device: string): { number: string } | undefined {
    if (!CLAIM.test(claim)) return undefined;
    const wanted = hash(code), claimHash = hash(claim);
    const p = [...this.open.values()].find((x) => x.codeHash === wanted);
    if (!p || this.over(p)) return undefined;
    if (p.claimHash === claimHash && p.number) return { number: p.number };
    if (p.state !== "waiting") return undefined;
    p.state = "claimed"; p.claimHash = claimHash; p.device = deviceName(device); p.number = String(randomInt(0, 10_000)).padStart(4, "0");
    return { number: p.number };
  }

  /** What became of a claim; the credential is given out to it alone, and for a minute after the first time. */
  outcome(claim: string): { state: "claimed" | "refused" | "expired" } | { state: "approved"; token: string } {
    const wanted = hash(claim);
    const p = [...this.open.values()].find((x) => x.claimHash === wanted);
    if (!p || this.over(p)) return { state: "expired" };
    if (p.state === "approved") {
      if (p.token && this.now() >= (p.tokenUntil ??= this.now() + AGAIN_MS)) p.token = undefined;
      return p.token ? { state: "approved", token: p.token } : { state: "expired" };
    }
    return { state: p.state === "refused" ? "refused" : "claimed" };
  }

  /** The person at the computer lets the phone in or not; false when there is none waiting. */
  decide(id: string, allow: boolean): boolean {
    const p = this.open.get(id);
    if (p?.state === "waiting" && !allow) { this.open.delete(id); return true; }
    if (!p || p.state !== "claimed" || this.over(p)) return false;
    if (allow) { p.token = this.o.addDevice(p.device ?? "Phone"); p.state = "approved"; } else p.state = "refused";
    return true;
  }

  clear(): void { this.open.clear(); }

  private over(p: Pairing): boolean { return p.expires <= this.now(); }
  private prune(): void { for (const [id, p] of this.open) if (this.over(p)) this.open.delete(id); }
}

/** What a device calls itself, as one short line. */
function deviceName(raw: string): string {
  return raw.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 60) || "Phone";
}

/** A name for a browser or a client by its user agent, before the person gives it another. */
export function deviceFromAgent(agent: string): string {
  const kind = /iPhone/.test(agent) ? "iPhone" : /iPad/.test(agent) ? "iPad" : /Android/.test(agent) ? "Android" : /Macintosh/.test(agent) ? "Mac" : /Windows/.test(agent) ? "Windows" : /Linux/.test(agent) ? "Linux" : "Device";
  const browser = /AISpace(?:Desktop|Mobile)\//.test(agent) ? "AI Space" : /EdgiOS|EdgA|Edg\//.test(agent) ? "Edge" : /CriOS|Chrome\//.test(agent) ? "Chrome" : /FxiOS|Firefox\//.test(agent) ? "Firefox" : /Safari\//.test(agent) ? "Safari" : "";
  return browser ? `${kind} · ${browser}` : kind;
}
