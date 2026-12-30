import { type Fields, isFields } from "../decode.ts";

/**
 * The model service failed a request and the runtime asks it again (docs/runtimes.md#live-chat): Claude
 * Code's `system`/`api_retry` line, which the Codex adapter writes too. Read by the panel and the terminal chat.
 */

/** What the conversation says meanwhile, by why: the message's key, and what `{detail}` stands for in it. */
export type Retry = { key: `chat.retry.${"rate" | "busy" | "line" | "status" | "other" | "plain"}`; detail: string };

const DETAIL_MAX = 200;

/** The retry an event tells of; undefined for any other event. A field the runtime left out or wrote differently makes the reason vaguer, never the event unread. */
export function retryOf(ev: Fields): Retry | undefined {
  if (ev.type !== "system" || ev.subtype !== "api_retry") return undefined;
  const status = typeof ev.error_status === "number" ? ev.error_status : undefined;
  const error = typeof ev.error === "string" ? ev.error.replace(/\s+/g, " ").trim().slice(0, DETAIL_MAX) : "";
  if (status === 429 || error === "rate_limit") return { key: "chat.retry.rate", detail: "" };
  if (status === 529 || error === "overloaded") return { key: "chat.retry.busy", detail: "" };
  if (status !== undefined) return { key: "chat.retry.status", detail: String(status) };
  // No answer at all: the connection failed or timed out.
  if (ev.error_status === null) return { key: "chat.retry.line", detail: "" };
  return error ? { key: "chat.retry.other", detail: error } : { key: "chat.retry.plain", detail: "" };
}

/** The model service answered after all, or the turn went on otherwise: what ends a retry's line. */
export const goesOn = (ev: Fields): boolean => ev.type === "stream_event" || ev.type === "assistant" || ev.type === "user" || ev.type === "result" || (ev.type === "system" && ev.subtype === "status");

/** Codex's `error` notification of a request it sends again (`willRetry`, app-server protocol of 0.175) as that line; null for any other. */
export function codexRetry(p: Fields): Fields | null {
  if (p.willRetry !== true) return null;
  const error = isFields(p.error) ? p.error : {};
  const info = error.codexErrorInfo;
  const line = { type: "system", subtype: "api_retry" };
  if (info === "rateLimitExceeded") return { ...line, error: "rate_limit" };
  if (info === "serverOverloaded") return { ...line, error: "overloaded" };
  // The message counts the tries ("Reconnecting... 1/2"); the reason stands beside it.
  const said = [error.additionalDetails, error.message].find((v) => typeof v === "string" && v.trim());
  // `{responseStreamDisconnected: {httpStatusCode}}` and the like: a connection's failure, null where nothing answered.
  const failed = isFields(info) ? Object.values(info).find(isFields) : undefined;
  return { ...line, ...(failed && (typeof failed.httpStatusCode === "number" || failed.httpStatusCode === null) ? { error_status: failed.httpStatusCode } : {}), ...(said ? { error: said } : {}) };
}
