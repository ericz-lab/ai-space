/**
 * Why a model call failed, read from the error the runtime returned, and how long the cell that
 * failed should rest for it (docs/model-machines.md#status). The runtimes give text: a CLI's own
 * message, an API's status and message, a peer's error passed on unchanged, an ssh failure. So the
 * reading is by words, in English and Chinese, as the CLIs and APIs write them.
 *
 *   credit     the account or key has no money left             rests 30 min, or until the time it names
 *   quota      the plan's allowance is used up for now          rests 15 min, or until the time it names
 *   rate       a short rate limit, or the vendor is overloaded  rests 1, 2, 4 … min (at most 30), or as told
 *   transport  the link failed: ssh, the network, a peer, a 5xx rests 1, 2, 4 … min (at most 10)
 *   auth       the sign-in or key was refused                   no rest: the next probe says whether it is signed in
 *   other      anything else: a bad request, a timeout, …       no rest
 *
 * A fallback (docs/model-machines.md#fallback) switches only on the first four: they are about the
 * account or the link, not the request.
 */

export const FAILURE_KINDS = ["credit", "quota", "rate", "auth", "transport", "other"] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

/** The kinds a cell rests for, and a call may move on to its next candidate for. */
export const REST_KINDS: ReadonlySet<FailureKind> = new Set(["credit", "quota", "rate", "transport"]);

/** `resetsAt`: epoch ms when the error itself said the account is back. */
export type Failure = { kind: FailureKind; resetsAt?: number };

const MIN = 60_000;
/** How long a cell rests, by cause, when the error does not say. */
export const REST_MS = {
  credit: 30 * MIN,
  quota: 15 * MIN,
  /** The first rate limit; each one in a row doubles it, up to `rateMax`. */
  rate: MIN,
  rateMax: 30 * MIN,
  /** The first transport failure; each one in a row doubles it, up to `transportMax`. */
  transport: MIN,
  transportMax: 10 * MIN,
  /** The most a time the error names is trusted: a week's window, and a day over. */
  longest: 8 * 24 * 60 * MIN,
  /** A rate limit or transport failure this long after the last rest ended starts a new run, at the first step again. */
  forget: 30 * MIN,
} as const;

/** The call's own end, not the runtime's: never a reason to rest or to switch. */
const OWN = /^(?:aborted\b|interrupted:|timed out\b)/i;
const CREDIT = /insufficient.?(?:balance|credit|fund)|insufficient_quota|credit balance is too low|\bcredits? (?:are |is )?(?:exhausted|used up)|out of credits?\b|payment required|\bAPI 402\b|balance is (?:insufficient|exhausted|used up)|token quota is insufficient|exceeded_current_quota_error|account is in good standing|\bbill is overdue|unpaid fees|free (?:allocated quota|tier)\b.{0,30}(?:exceeded|exhausted)|余额不足|无可用资源包|欠费|请充值/i;
/** A plan's own limit that comes back at a time it names, whatever it adds of a balance to go on with (Zhipu's 1316). */
const CAP = /使用上限.*重置/s;
const QUOTA = /usage.?limit|limit (?:has been |was )?reached|hit your (?:[\w-]+ )*limit|quota|usage_limit_reached|out of (?:budget|tokens)|budget\b.{0,60}(?:exceeded|exhausted)|\b[rt]pd\b|使用上限|limit.{0,24}resets|RESOURCE_EXHAUSTED|额度|用量|套餐|限额/i;
/**
 * A window of a minute or less, or how many at once: a rate limit, whatever else the error calls it. Alibaba's
 * "Allocated quota exceeded" is its tokens per minute, back within one; its free quota and a plan's hours,
 * weeks and months say so before the same words.
 */
const MINUTE = /per.?(?:second|minute|sec|min)\b|\b[rt]p[ms]\b|(?:token|call|request) rate limit|rate limit reached|concurren|(?:^ *|[^\w ] ?|\b(?!(?:free|hour|week|month) )\w+ )allocated quota exceeded|并发|每分钟|每秒/i;
/** A window longer than a minute, or a plan's own limit: what MINUTE is not. */
const LONG = /usage.?limit|hit your|limit.{0,24}resets|per.?(?:hour|day|week|month)|\bhours?\b|-hour\b|hourly|daily|weekly|monthly|\b[rt]pd\b|小时|每天|每日|每周|每月/i;
const RATE = /rate.?limit|too many requests|\b429\b|overloaded|at capacity|\b529\b|频率|太频繁|请求过多/i;
const AUTH = /not logged in|please (?:run )?\/?login|log ?in again|unauthori[sz]ed|\b401\b|invalid (?:x-)?api.?key|invalid_api_key|invalid bearer|authentication(?:_error| failed| required)|please sign in|not signed in|token (?:has )?(?:expired|been revoked|is invalid)|\bforbidden\b|\b403\b|permission denied \(publickey|rejected the token|no DEEPSEEK_API_KEY|no signed-in account/i;
/** An error on the way to a sign-in: refused, unless the link failed ("OAuth token refresh failed: fetch failed"). */
const SIGN_IN = /oauth token/i;
const TRANSPORT =
  /broken pipe|connection (?:reset|closed|refused|timed out|lost)|connection to \S+ closed|network is unreachable|no route to host|could not resolve (?:hostname|host)|name or service not known|temporary failure in name resolution|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|EPIPE|network error|no such host|dial tcp|i\/o timeout|TLS handshake timeout|socket hang up|fetch failed|unable to connect|stream disconnected|error sending request|kex_exchange_identification|ssh_exchange_identification|^ssh: |the link dropped|peer stream:|operation timed out|\b(?:API|HTTP)(?: Error)?:? (?:50[0234]|52\d|530)\b|internal server error|bad gateway|service unavailable|gateway time-?out/i;

/** How the model gateway says a provider refused its key (gateway/service.ts), before the provider's own words. */
export const KEY_REFUSED = "the provider refused its key";

/** How a turn's error begins when its conversation could not be compacted (runtimes/live.ts), before the runtime's reason. */
export const COMPACTION_FAILED = "the conversation could not be compacted";

/**
 * What was sent does not fit the model's context window, as the CLIs and vendors say it. By their own error pages
 * (read 2026-12-30): Claude Code "Context limit reached · /compact …", Alibaba "Range of input length should be [1, n]",
 * "… must be smaller than max_model_seq_len_" and "Total message token length exceed model limit", Kimi "Input token
 * length too long", Zhipu "Prompt 超长" (Z.ai "Prompt too long"), Volcengine "Total tokens of image and text exceed max
 * message tokens".
 */
const TOO_LONG = /prompt (?:is )?(?:too long|超长)|context limit reached|range of input length should be|smaller than max_model_seq_len|total message token length exceed|total tokens of image and text exceed|input token length too long|(?:conversation|input|request|context) (?:is )?too long|context.?(?:length|window)[\w ]{0,20}exceed|exceed\w* (?:the |its |your )?(?:[\w']+ )?(?:maximum |max )?context|maximum context length|out of room in the model's context|上下文.{0,10}(?:过长|超出|超过)/i;
export const tooLong = (error: string): boolean => TOO_LONG.test(error);

/** Why a call failed, and when the account is back if the error said so. */
export function classifyFailure(error: string, now = Date.now()): Failure {
  const text = error.trim();
  if (OWN.test(text)) return { kind: "other" };
  const kind = kindOf(text);
  const at = kind === "credit" || kind === "quota" || kind === "rate" ? resetsAt(text, now) : undefined;
  return at === undefined ? { kind } : { kind, resetsAt: at };
}

function kindOf(text: string): FailureKind {
  // Words inside a link are its path, not what the vendor said (a quota-increase URL on a rate limit).
  // Nor is a context limit an account's, whatever else the error says after it.
  const words = text.replace(/https?:\/\/\S+/g, "").replace(TOO_LONG, " ");
  if (words.includes(KEY_REFUSED)) return "auth";
  if (CREDIT.test(words) && !CAP.test(words)) return "credit";
  const minuteOnly = MINUTE.test(words) && !LONG.test(words);
  if (QUOTA.test(words) && !minuteOnly) return "quota";
  if (RATE.test(words) || minuteOnly) return "rate";
  if (AUTH.test(words)) return "auth";
  if (TRANSPORT.test(text)) return "transport";
  if (SIGN_IN.test(words)) return "auth";
  return "other";
}

/**
 * When the account is back, as the error says it; undefined when it does not say, or names a time
 * past or further off than `REST_MS.longest`. Read, in order: Claude Code's `limit reached|<unix>`,
 * `resets_at` / `resets_in_seconds` (Codex's and ChatGPT's), a Retry-After the API adapter appended
 * (`retry after 30s`), `try again in 2h 5m` / `resets in …`, an ISO time with its offset, and a
 * wall-clock time (`resets 3pm (America/Los_Angeles)`, with a day before it `resets Jan 2, 9am` or `resets Monday 9am`, `try again at Oct 29th, 2026 3:05 PM`) in the
 * zone it names, else this machine's.
 */
export function resetsAt(text: string, now = Date.now(), zone?: string): number | undefined {
  const ok = (t: number | undefined) => (t !== undefined && Number.isFinite(t) && t > now && t <= now + REST_MS.longest ? t : undefined);
  const unix = /limit reached\|(\d{10})\b/i.exec(text) ?? /"?resets_at"?\s*[:=]\s*(\d{10})\b/i.exec(text);
  if (unix) return ok(Number(unix[1]) * 1000);
  const inSeconds = /"?resets_in_seconds"?\s*[:=]\s*(\d+)/i.exec(text) ?? /retry.?after:?\s*(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?\b/i.exec(text);
  if (inSeconds) return ok(now + Math.round(Number(inSeconds[1]) * 1000));
  const after = /(?:try again|retry|resets?|back) in\s+(?:(\d+)\s*d(?:ays?)?\b[\s,]*)?(?:(\d+)\s*h(?:ours?|rs?)?\b[\s,]*)?(?:(\d+)\s*m(?:in(?:utes?|s)?)?\b[\s,]*)?(?:(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?\b)?/i.exec(text);
  if (after && (after[1] || after[2] || after[3] || after[4])) {
    const ms = ((Number(after[1] ?? 0) * 24 + Number(after[2] ?? 0)) * 60 + Number(after[3] ?? 0)) * MIN + Number(after[4] ?? 0) * 1000;
    return ok(now + ms);
  }
  const iso = /(?:resets?|reset at|try again at|available at|until)\s*(?:at\s*)?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:Z|UTC|GMT|[+-]\d{2}:?\d{2}))/i.exec(text);
  if (iso) {
    const normal = iso[1]!.replace(/^(\d{4}-\d{2}-\d{2})[ T]/, "$1T").replace(/\s*(?:UTC|GMT)$/i, "Z").replace(/\s+/g, "").replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    return ok(Date.parse(normal));
  }
  const codex = /try again at\s+(?:([A-Z][a-z]{2})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? )?(\d{1,2}):(\d{2})\s*([AP]M)\b/i.exec(text);
  if (codex) {
    const hour = to24(Number(codex[4]), codex[6]!);
    const minute = Number(codex[5]);
    if (codex[1]) {
      const month = MONTHS.indexOf(codex[1].slice(0, 3).toLowerCase());
      if (month < 0) return undefined;
      return ok(wallTime(Number(codex[3]), month, Number(codex[2]), hour, minute, zone ?? localZone()));
    }
    return ok(nextWallTime(hour, minute, zone ?? localZone(), now));
  }
  const dated = /resets?\s+(?:on\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?|(sun|mon|tue|wed|thu|fri|sat)[a-z]*)(?:,|\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*([ap]m)\b(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?/i.exec(text);
  if (dated) {
    const [, month, day, year, weekday, hour, minute, ampm, named] = dated;
    const tz = named ?? zone ?? localZone();
    const today = new Date(now + zoneOffset(now, tz));
    const at = (y: number, m: number, d: number) => wallTime(y, m, d, to24(Number(hour), ampm!), Number(minute ?? 0), tz);
    if (weekday) {
      const ahead = (DAYS.indexOf(weekday.toLowerCase()) - today.getUTCDay() + 7) % 7;
      const next = (d: number) => at(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + d);
      return ok(next(ahead) > now ? next(ahead) : next(ahead + 7));
    }
    const on = (y: number) => at(y, MONTHS.indexOf(month!.toLowerCase()), Number(day));
    if (year) return ok(on(Number(year)));
    // No year: this one's, or the next one's for a January named in December.
    return ok(on(today.getUTCFullYear()) > now ? on(today.getUTCFullYear()) : on(today.getUTCFullYear() + 1));
  }
  const claude = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\b(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?/i.exec(text);
  if (claude) return ok(nextWallTime(to24(Number(claude[1]), claude[3]!), Number(claude[2] ?? 0), claude[4] ?? zone ?? localZone(), now));
  return undefined;
}

/**
 * How long a cell rests after a failure: the time the error named when it named one, else the
 * default for the cause; rate limits and transport failures double with each one in a row (`streak`,
 * 1 for the first). Undefined for the kinds that do not rest.
 */
export function restFor(failure: Failure, now: number, streak = 1): { until: number; said: boolean } | undefined {
  if (!REST_KINDS.has(failure.kind)) return undefined;
  if (failure.resetsAt !== undefined) return { until: failure.resetsAt, said: true };
  const step = Math.max(0, Math.min(streak, 16) - 1);
  const ms =
    failure.kind === "credit" ? REST_MS.credit
    : failure.kind === "quota" ? REST_MS.quota
    : failure.kind === "rate" ? Math.min(REST_MS.rate * 2 ** step, REST_MS.rateMax)
    : Math.min(REST_MS.transport * 2 ** step, REST_MS.transportMax);
  return { until: now + ms, said: false };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const to24 = (h: number, ampm: string) => (h % 12) + (/pm/i.test(ampm) ? 12 : 0);

function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** The offset of `zone` from UTC at an instant, in ms; 0 for a zone Intl does not know. */
function zoneOffset(at: number, zone: string): number {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })
        .formatToParts(new Date(at))
        .map((p) => [p.type, Number(p.value)]),
    ) as Record<string, number>;
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour! % 24, parts.minute!, parts.second!) - Math.floor(at / 1000) * 1000;
  } catch {
    return 0;
  }
}

/** A wall-clock time in a zone as an instant. */
function wallTime(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const guess = Date.UTC(year, month, day, hour, minute);
  const first = guess - zoneOffset(guess, zone);
  // Once more at the found instant, for a time near a daylight-saving change.
  return guess - zoneOffset(first, zone);
}

/** The next time the clock in `zone` shows hour:minute after `now`. */
function nextWallTime(hour: number, minute: number, zone: string, now: number): number {
  const local = new Date(now + zoneOffset(now, zone));
  const today = wallTime(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour, minute, zone);
  return today > now ? today : wallTime(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1, hour, minute, zone);
}
