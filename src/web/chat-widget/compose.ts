/**
 * The box the person types in, apart from the DOM: the text kept per thread
 * while they look elsewhere, and which key press sends.
 */

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * Unsent text, one entry per scope and thread (`null` = the scope before its
 * first thread). Held in memory and, when the page allows it, in the browser's
 * storage, so a reload keeps it; a storage that throws (private mode, quota)
 * is ignored.
 */
export class Drafts {
  private readonly mem = new Map<string, string>();

  constructor(
    private readonly prefix: string,
    private readonly storage?: DraftStorage,
  ) {}

  private key(scope: string, threadId: number | null): string {
    return `${this.prefix}${scope}#${threadId ?? "new"}`;
  }

  get(scope: string, threadId: number | null): string {
    const k = this.key(scope, threadId);
    const held = this.mem.get(k);
    if (held !== undefined) return held;
    try {
      return this.storage?.getItem(k) ?? "";
    } catch {
      return "";
    }
  }

  /** Keep the text, or with nothing but blanks forget the entry. */
  set(scope: string, threadId: number | null, text: string): void {
    const k = this.key(scope, threadId);
    const keep = text.trim() ? text : "";
    this.mem.set(k, keep);
    try {
      if (keep) this.storage?.setItem(k, keep);
      else this.storage?.removeItem(k);
    } catch {
      /* the copy in memory still holds for this page */
    }
  }
}

/**
 * What the box (or a thread's draft) holds once a message that was never sent
 * comes back to it: the message, before whatever was typed since. A turn that
 * took nothing from the box (a retry) gives nothing back and leaves it as it is.
 */
export function giveBack(taken: string, now: string): string {
  if (!taken) return now;
  return now.trim() ? `${taken}\n${now}` : taken;
}

/** `make` for everyone who needs what it makes: whoever asks for the same `key` while it is being made waits for that one. */
export function shared<K, T>(make: () => Promise<T>): (key: K) => Promise<T> {
  let making: { key: K; made: Promise<T> } | null = null;
  return (key) => {
    if (making?.key === key) return making.made;
    const mine = { key, made: make().finally(() => { if (making === mine) making = null; }) };
    making = mine;
    return mine.made;
  };
}
