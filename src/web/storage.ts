/**
 * This browser's `localStorage`, read and written so that storage the browser refuses (a privacy
 * mode, a sandboxed frame, a full quota, no browser at all) never throws: a read finds nothing and
 * a write keeps nothing, so a remembered choice lasts for this page only.
 *
 * Every key the panel keeps stays named as it was when it was first written: a renamed key loses
 * what people saved under the old one.
 */

/** The part of `Storage` the panel uses; tests hand in a map. */
export type KV = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** `localStorage`, or null where there is none or touching it throws. */
export function browserStorage(): KV | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Guarded reads and writes over a storage, `localStorage` when none is given. */
export function storedIn(kv: () => KV | null) {
  const get = (key: string): string | null => {
    try {
      return kv()?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };
  /** Whether it was kept: refused or full storage keeps nothing, and the value lasts for this page only. */
  const keep = (key: string, value: string): boolean => {
    try {
      const to = kv();
      to?.setItem(key, value);
      return !!to;
    } catch {
      return false;
    }
  };
  const set = (key: string, value: string): void => void keep(key, value);
  const remove = (key: string): void => {
    try {
      kv()?.removeItem(key);
    } catch {
      // Refused storage: nothing was kept to remove.
    }
  };
  return {
    get,
    set,
    keep,
    remove,
    /** The value parsed as JSON, unchecked (decode it): undefined when absent or not JSON. */
    getJson: (key: string): unknown => {
      const raw = get(key);
      if (raw === null) return undefined;
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return undefined;
      }
    },
    setJson: (key: string, value: unknown): void => set(key, JSON.stringify(value)),
  };
}

/** This browser's `localStorage`, where storage refused reads nothing and keeps nothing. */
export const stored = storedIn(browserStorage);
