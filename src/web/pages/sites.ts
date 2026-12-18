// Where a page's routes are: this machine's own, or another machine's through the hub
// (docs/pages.md#pages-on-other-machines).
import type { Site } from "./types.ts";

/** A page as the API sends it, and the machine it was asked of. */
export type SentSite = Omit<Site, "id" | "peer">;
type Place = Pick<Site, "peer" | "name">;

const enc = encodeURIComponent;

export const sitesApi = (peer?: string) => (peer ? `/api/peers/${enc(peer)}/pages/sites` : "/api/pages/sites");
export const siteApi = (s: Place) => `${sitesApi(s.peer)}/${s.name}`;
export const previewAt = (s: Place, v: number) => `/pages/preview/${s.peer ? `${enc(s.peer)}/` : ""}${s.name}@${v}/`;

/** Only its own machine can open a loopback address. */
export function loopback(url: string): boolean {
  try {
    return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$|\.localhost$/.test(new URL(url).hostname);
  } catch {
    return true;
  }
}

export function asSite(s: SentSite, peer: string | undefined, origin: string): Site {
  if (!peer) return { ...s, id: s.name };
  return { ...s, id: `${peer}/${s.name}`, peer, url: loopback(s.url) ? origin + previewAt({ peer, name: s.name }, s.current) : s.url };
}
