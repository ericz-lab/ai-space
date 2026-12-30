/**
 * When the connections of before are likely gone: the computer woke, or it is on another network
 * (another Wi-Fi, a cable, a VPN). Nothing in Electron's main process says the second, so the
 * computer's own addresses are looked at every few seconds.
 */
import type { NetworkInterfaceInfo } from "node:os";

export type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

/**
 * The networks this computer is on, as one text. Left out: this computer itself, and link-local and
 * private IPv6 addresses, which come and go by themselves (macOS makes tunnels with one to the
 * person's other devices, several a minute); of another IPv6 address only its network counts, as the rest
 * changes every few hours.
 */
export function networksOf(all: Interfaces): string {
  const out: string[] = [];
  for (const [name, list] of Object.entries(all))
    for (const a of list ?? []) {
      if (a.internal || /^(?:fe[89ab][0-9a-f]:|f[cd][0-9a-f]{2}:|169\.254\.)/i.test(a.address)) continue;
      out.push(`${name} ${a.family === "IPv6" ? a.address.split(":").slice(0, 4).join(":") : a.address}`);
    }
  return [...new Set(out)].sort().join("\n");
}

const EVERY_MS = 3_000;

/** Calls `changed` each time the computer is on other networks than before, and is on one. Returns what ends it. */
export function watchNetworks(read: () => Interfaces, changed: () => void, everyMs = EVERY_MS): () => void {
  let was = networksOf(read());
  const timer = setInterval(() => {
    const now = networksOf(read());
    if (now === was) return;
    was = now;
    if (now) changed();
  }, everyMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

const FIRST_MS = 2_000;
const MOST_MS = 30_000;

/**
 * When a Space that cannot be reached is asked again: after 2, 4, 8 and 16 seconds, then every 30.
 * `due` says whether that is now, from what is known of each at every tick.
 */
export class Again {
  private readonly at = new Map<string, { tries: number; next: number }>();

  due(id: string, away: boolean, now: number): boolean {
    if (!away) {
      this.at.delete(id);
      return false;
    }
    const x = this.at.get(id) ?? { tries: 0, next: now + FIRST_MS };
    this.at.set(id, x);
    if (now < x.next) return false;
    x.tries++;
    x.next = now + Math.min(MOST_MS, FIRST_MS * 2 ** x.tries);
    return true;
  }
}
