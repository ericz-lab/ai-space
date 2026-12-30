/**
 * Secrets by the name in front of them: `OPENAI_API_KEY=…`, `"password": "…"`, `Authorization: Token …`,
 * `Cookie: …`. One rule for what a page sends (feedback/context.ts, which hides them) and for what a memory fact
 * says (agents/memory-sync.ts, which holds the fact back). Key formats that show by themselves (`sk-…`) are the
 * callers' own. Browser-safe: the Fix this script bundles it.
 *
 * Every pattern starts at a fixed word and what it reads is consumed or bounded, so the time stays linear.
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
/** In quotes up to the closing one, or to the end of the line when the text was cut; bare up to a separator. */
const VALUE = /\\"(?:[^"\\\n]|\\[^"\n])*(?:\\")?|"(?:[^"\\]|\\[\s\S])*"|"[^"\n]*|'(?:[^'\\]|\\[\s\S])*'|'[^'\n]*|[^\s,;&"'<>]+/;
/** The value's first eight characters when it has that many without a space. */
const LONG = /\\?["']?[^\s"'<>]{8}/;

const assigned = (name: RegExp, flags: string) => new RegExp(`(${name.source}${IS.source})(?=(${LONG.source})?)(${VALUE.source})`, flags);
const ASSIGNED = [assigned(NAME, "gi"), assigned(CAMEL, "g")];
/** `Bearer` is a format of its own to both callers, header or not. */
const AUTHORIZATION = /(\bauthorization\\?["']?\s*[:=]\s*\\?["']?(?:Token|Basic|Digest|Negotiate|ApiKey|Api-Key|Key)[ \t]+)(?=([^\s"'<>]{8}))([^\s,;"'<>\\]+)/gi;
const PAIR = /[^\s=;,"'\\]{1,128}=(?:"[^"\n]*"|[^\s;,"'\\]*)/;
const COOKIE = new RegExp(`(\\bcookie\\\\?["']?\\s*[:=]\\s*\\\\?["']?)(?=([^\\s=;,"'\\\\]{1,128}=[^\\s;,"'\\\\]{8})?)(${PAIR.source}(?:;[ \\t]*(?:${PAIR.source}|(?:HttpOnly|Secure|Partitioned)\\b))*)`, "gi");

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

/** `text` with each such value replaced by `[redacted]`; its name stays. */
export function hideNamedSecrets(text: string): string {
  const hide = (all: string, before: string, _long: string | undefined, value: string) => (isValue(value) ? `${before}[redacted]` : all);
  let out = text.replace(COOKIE, hide).replace(AUTHORIZATION, hide);
  for (const re of ASSIGNED) out = out.replace(re, hide);
  return out;
}

/** Whether `text` gives such a name a value of at least eight characters in a row: a shorter one is mostly an example. */
export function hasNamedSecret(text: string): boolean {
  for (const re of [COOKIE, AUTHORIZATION, ...ASSIGNED]) for (const m of text.matchAll(re)) if (m[2] && isValue(m[3]!)) return true;
  return false;
}
