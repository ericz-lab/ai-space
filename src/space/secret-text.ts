/**
 * Secrets by the name in front of them: `OPENAI_API_KEY=…`, `"password": "…"`, `Authorization: Token …`,
 * `Cookie: …`. One rule for what a page sends (feedback/context.ts, which hides them) and for what a memory fact
 * says (agents/memory-sync.ts, which holds the fact back). Key formats that show by themselves (`sk-…`) are the
 * callers' own. Browser-safe: the Fix this script bundles it.
 *
 * Every pattern starts at a fixed word and what it reads is consumed or bounded, so the time stays linear. None
 * repeats a group over the text: past a million steps the engine gives up and answers "no match" for all of it. A
 * value in quotes and a cookie's pairs are therefore read by hand.
 */

/**
 * `token` in `DB_TOKEN`, `x-token` and `"token"`, not in `tokens` or `tokenizer`: the name has to
 * end there. The character before it is matched with it: a lookbehind stops the whole script in Safari before 16.4.
 */
const NAME = /(?:^|[^A-Za-z0-9])(?:(?:api|access|private|secret)[_-]?key|(?:access|refresh|auth|id|session)[_-]?token|client[_-]?secret|password|passwd|passphrase|secret|token)/;
/** The same behind a lowercase letter, where only its capital shows where it begins: `dbPassword`, `botToken`. */
const CAMEL = /[a-z0-9](?:ApiKey|AccessKey|PrivateKey|SecretKey|Password|Passphrase|Secret|Token)/;
/** Up to the value, over the name's closing quote (escaped in JSON inside a string); a comparison is no assignment. */
const IS = /\\?["'`]?\s*(?::=|[:=])(?!=)\s*/;
/** A value without quotes, up to a separator. */
const BARE = /[^\s,;&"'<>]+/y;
/** The value's first eight characters when it has that many without a space. */
const LONG = /\\?["']?[^\s"'<>]{8}/y;

const assigned = (name: RegExp, flags: string) => new RegExp(name.source + IS.source, flags);
const ASSIGNED = [assigned(NAME, "gi"), assigned(CAMEL, "g")];

const endOf = (sticky: RegExp, text: string, at: number): number => {
  sticky.lastIndex = at;
  return sticky.test(text) ? sticky.lastIndex : at;
};

/** Where the value at `at` ends: in quotes at the closing one, or at the end of the line when the text was cut; `at` for none. */
function valueEnd(text: string, at: number): number {
  const inJson = text.startsWith('\\"', at);
  const quote = inJson ? '"' : text[at];
  if (quote !== '"' && quote !== "'") return endOf(BARE, text, at);
  let i = at + (inJson ? 2 : 1);
  // JSON inside a string: its own quotes are escaped, a bare one or the line's end is the string's.
  if (inJson) {
    for (; i < text.length && text[i] !== '"' && text[i] !== "\n"; i++) {
      if (text[i] !== "\\") continue;
      if (text[i + 1] === '"') return i + 2;
      if (i + 1 >= text.length || text[i + 1] === "\n") return i;
      i++;
    }
    return i;
  }
  for (; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i + 1;
  }
  for (i = at + 1; i < text.length && text[i] !== quote && text[i] !== "\n"; ) i++;
  return i;
}

/** `Bearer` is a format of its own to both callers, header or not. */
const AUTHORIZATION = /(\bauthorization\\?["']?\s*[:=]\s*\\?["']?(?:Token|Basic|Digest|Negotiate|ApiKey|Api-Key|Key)[ \t]+)(?=([^\s"'<>]{8}))([^\s,;"'<>\\]+)/gi;
const PAIR = /[^\s=;,"'\\]{1,128}=(?:"[^"\n]*"|[^\s;,"'\\]*)/;
const COOKIE = /\bcookie\\?["']?\s*[:=]\s*\\?["']?/gi;
const FIRST_PAIR = new RegExp(PAIR.source, "y");
const NEXT_PAIR = new RegExp(`;[ \\t]*(?:${PAIR.source}|(?:HttpOnly|Secure|Partitioned)\\b)`, "iy");
const LONG_PAIR = /[^\s=;,"'\\]{1,128}=[^\s;,"'\\]{8}/y;

function cookieEnd(text: string, at: number): number {
  let end = endOf(FIRST_PAIR, text, at);
  if (end === at) return at;
  for (let next = endOf(NEXT_PAIR, text, end); next > end; next = endOf(NEXT_PAIR, text, end)) end = next;
  return end;
}

/** What stands behind such a name without being its value: a type, a remark, a variable, something already hidden. */
const NO_VALUE = new RegExp(
  `^(?:${[
    "string|str|number|boolean|bool|int|object|array|any|unknown|never|void|null|nil|none|undefined|true|false",
    "required|optional|missing|invalid|expired|empty|unset|wrong|incorrect|rejected|failed|hidden|redacted",
    "yes|no|not|is|was|must|the|a|an|your|see|from|for|in|to",
    "[*•.]+",
    "\\$\\{?[A-Z_][A-Z0-9_]*\\}?|%[A-Z_][A-Z0-9_]*%|(?:process|Bun|import\\.meta)\\.env\\.\\w+",
  ].join("|")})?$`,
  "i",
);
const isValue = (raw: string): boolean => {
  if (raw.startsWith("[redacted")) return false;
  // Whatever a value this long says, it is none of the words.
  return raw.length > 200 || !NO_VALUE.test(raw.replace(/^\\?["']/, "").replace(/\\?["']$/, "").replace(/[)\][!?]{1,4}$/, ""));
};

type Found = { from: number; to: number; long: boolean };
/** The values behind the names `name` finds: where each stands, and whether it has eight characters in a row. */
function* valuesOf(text: string, name: RegExp, endAt: (text: string, at: number) => number, long: RegExp): Generator<Found> {
  const names = new RegExp(name.source, name.flags);
  for (let m = names.exec(text); m; m = names.exec(text)) {
    const from = names.lastIndex;
    const to = endAt(text, from);
    names.lastIndex = to > from ? to : m.index + 1;
    if (to > from && isValue(text.slice(from, to))) yield { from, to, long: endOf(long, text, from) > from };
  }
}

function hideAll(text: string, values: Iterable<Found>): string {
  let out = "";
  let at = 0;
  for (const { from, to } of values) {
    out += `${text.slice(at, from)}[redacted]`;
    at = to;
  }
  return out + text.slice(at);
}

/** `text` with each such value replaced by `[redacted]`; its name stays. */
export function hideNamedSecrets(text: string): string {
  let out = hideAll(text, valuesOf(text, COOKIE, cookieEnd, LONG_PAIR));
  out = out.replace(AUTHORIZATION, (all: string, before: string, _long: string | undefined, value: string) => (isValue(value) ? `${before}[redacted]` : all));
  for (const name of ASSIGNED) out = hideAll(out, valuesOf(out, name, valueEnd, LONG));
  return out;
}

/** Whether `text` gives such a name a value of at least eight characters in a row: a shorter one is mostly an example. */
export function hasNamedSecret(text: string): boolean {
  for (const v of valuesOf(text, COOKIE, cookieEnd, LONG_PAIR)) if (v.long) return true;
  for (const m of text.matchAll(AUTHORIZATION)) if (m[2] && isValue(m[3]!)) return true;
  for (const name of ASSIGNED) for (const v of valuesOf(text, name, valueEnd, LONG)) if (v.long) return true;
  return false;
}
