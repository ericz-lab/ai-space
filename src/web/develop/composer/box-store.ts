import { array, decode, lenient, object, optional, string } from "../../../space/decode.ts";
import { requestId } from "../../request-id.ts";
import { type KV, storedIn } from "../../storage.ts";
import type { SessionKey } from "../develop-api.ts";
import { type Draft, draftKey, encodeDraft, decodeReport, reportKey, type RuntimeCommand, sentKey, type SessionReport } from "../develop-composer-rules.ts";

/**
 * What the message boxes keep in the browser (docs/develop.md#composer). `localStorage` holds about
 * 5 MB for the whole panel, and what the person wrote comes first in it: a runtime's command list is
 * kept once for all the sessions that have it, the newest lists only, and a draft that finds no room
 * takes that of what can be read again, then goes without its pictures.
 */

/** The part of `Storage` this needs: a map does in tests. */
export type Shelf = KV & Pick<Storage, "key" | "length">;

const LISTS_KEY = "develop.commands";
/** One per runtime, account and project that is in use; an older one comes back with the next turn. */
const MAX_LISTS = 8;

const command = object({ name: string, description: string, argumentHint: string });
const listsDecoder = array(object({ id: string, commands: array(command) }));
const reportLine = object({ list: optional(lenient(string)) });

export class BoxStore {
  private readonly kv;
  private tidied = false;
  /** The kept list a session's commands are, so that a report written with each call of a turn compares nothing. */
  private ids = new WeakMap<RuntimeCommand[], string>();

  constructor(private readonly shelf: () => Shelf | null) {
    this.kv = storedIn(shelf);
  }

  report(session: SessionKey): SessionReport {
    this.tidy();
    const raw = this.kv.get(reportKey(session));
    const report = decodeReport(raw);
    const id = listOf(raw);
    const commands = id ? this.lists().find((l) => l.id === id)?.commands : undefined;
    if (!commands) return report;
    this.ids.set(commands, id!);
    return { ...report, commands };
  }

  keepReport(session: SessionKey, { commands, ...rest }: SessionReport): void {
    const list = commands ? this.keepList(commands) : undefined;
    this.kv.setJson(reportKey(session), { commands: null, ...rest, ...(list ? { list } : {}) });
  }

  /** Keep a draft: `all` of it (as `encodeDraft` writes it), its `words` with a count of the pictures left out, or `nothing`. */
  keepDraft(session: SessionKey, draft: Draft): "all" | "words" | "nothing" {
    const key = draftKey(session);
    const whole = encodeDraft(draft);
    if (whole === null) return this.kv.remove(key), "all";
    if (this.kv.keep(key, whole)) return "all";
    this.drop((k) => k === LISTS_KEY || k.startsWith(reportKey("")));
    if (this.kv.keep(key, whole)) return "all";
    const words = encodeDraft({ ...draft, images: [], lostImages: draft.lostImages + draft.images.length })!;
    if (this.kv.keep(key, words)) return "words";
    this.drop((k) => k.startsWith(sentKey("")) && k !== sentKey(session));
    return this.kv.keep(key, words) ? "words" : "nothing";
  }

  private lists(): { id: string; commands: RuntimeCommand[] }[] {
    try {
      return decode(this.kv.get(LISTS_KEY) ?? "[]", listsDecoder, "command lists");
    } catch {
      return [];
    }
  }

  /** The list's id, kept as the newest one; undefined when there is no room for it. */
  private keepList(commands: RuntimeCommand[]): string | undefined {
    const known = this.ids.get(commands);
    if (known) return known;
    const said = JSON.stringify(commands);
    const lists = this.lists();
    const same = lists.find((l) => JSON.stringify(l.commands) === said);
    const id = same?.id ?? requestId();
    if (lists[0]?.id !== id && !this.kv.keep(LISTS_KEY, JSON.stringify([{ id, commands }, ...lists.filter((l) => l.id !== id)].slice(0, MAX_LISTS)))) return undefined;
    this.ids.set(commands, id);
    return id;
  }

  /** Reports written before the lists were shared held one each: about 20 KB a session, never removed. */
  private tidy(): void {
    if (this.tidied) return;
    this.tidied = true;
    for (const key of this.keys()) {
      if (!key.startsWith(reportKey(""))) continue;
      const report = decodeReport(this.kv.get(key));
      if (!report.commands) continue;
      // Out of the way first: a full storage has no room for the shared list beside it.
      this.kv.remove(key);
      this.keepReport(key.slice(reportKey("").length), report);
    }
  }

  private drop(which: (key: string) => boolean): void {
    this.ids = new WeakMap();
    for (const key of this.keys()) if (which(key)) this.kv.remove(key);
  }

  private keys(): string[] {
    try {
      const shelf = this.shelf();
      return Array.from({ length: shelf?.length ?? 0 }, (_, i) => shelf?.key(i) ?? "");
    } catch {
      return [];
    }
  }
}

function listOf(raw: string | null): string | undefined {
  try {
    return raw ? decode(raw, reportLine, "report").list : undefined;
  } catch {
    return undefined;
  }
}

export const boxStore = new BoxStore(() => localStorage);
