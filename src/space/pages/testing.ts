/** Helpers for tests, the kinds' included (src/kinds/<id>/<id>.test.ts). */
import { MemoryObjects } from "./objects.ts";
import { Store } from "./store.ts";

export const enc = (s: string) => new TextEncoder().encode(s);
export const dec = (b: Uint8Array | null) => new TextDecoder().decode(b ?? new Uint8Array());
export const storeOptions = { maxSiteBytes: 1_000_000, maxFiles: 100, keepVersions: 3 };

/** A store in memory. */
export function memoryStore() {
  const objects = new MemoryObjects();
  const store = new Store(":memory:", objects, storeOptions);
  return { objects, store };
}
