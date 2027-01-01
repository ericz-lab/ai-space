import type { Database } from "bun:sqlite";
import { bodyFields } from "../decode.ts";
import { type Handler, error, json } from "../http.ts";

/**
 * How long one dictation may be (docs/speech.md#how-long-one-recording-may-be): one setting of the Space, for every
 * client. A client learns it from the live session's `ready` (`dictation_seconds`), so a change holds from the next recording on.
 */

/** What holds while nothing is set, and for a client or a recording that is not told. */
export const DEFAULT_SECONDS = 90;
export const MIN_SECONDS = 30;
/** What voice-studio takes in one session. */
export const MAX_SECONDS = 45 * 60;

const KEY = "voice.seconds";

export class DictationLength {
  constructor(private readonly db: Database) {
    db.exec("CREATE TABLE IF NOT EXISTS panel_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }
  get seconds(): number {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM panel_kv WHERE key = ?").get(KEY);
    const saved = Number(row?.value);
    return valid(saved) ? saved : DEFAULT_SECONDS;
  }
  set seconds(seconds: number) {
    this.db.query("INSERT INTO panel_kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(KEY, String(seconds));
  }
}

const valid = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= MIN_SECONDS && n <= MAX_SECONDS;

/** GET, PUT /api/voice/length   { ok, seconds, min, max }; PUT takes { seconds }. */
export function createDictationLengthRoutes(length: DictationLength): Record<string, Record<"GET" | "PUT", Handler>> {
  const answer = () => json({ ok: true, seconds: length.seconds, min: MIN_SECONDS, max: MAX_SECONDS });
  return {
    "/api/voice/length": {
      GET: answer,
      PUT: async (req) => {
        const seconds = (await bodyFields(req))?.seconds;
        if (!valid(seconds)) return error(400, `seconds must be a whole number from ${MIN_SECONDS} to ${MAX_SECONDS}`);
        length.seconds = seconds;
        return answer();
      },
    },
  };
}
