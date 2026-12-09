/** Helpers for tests, the kinds' included (kinds/<id>/<id>.test.ts). */
import { Database } from "bun:sqlite";
import { MemoryObjects } from "./objects.ts";
import { Store } from "./store.ts";

export const enc = (s: string) => new TextEncoder().encode(s);
export const storeOptions = { maxSiteBytes: 1_000_000, maxFiles: 100, keepVersions: 3 };

/** A store in memory. */
export function memoryStore() {
  const objects = new MemoryObjects();
  const store = new Store(new Database(":memory:"), objects, storeOptions);
  return { objects, store };
}
