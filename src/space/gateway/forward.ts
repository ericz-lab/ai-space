import { type Fields, fieldsOrNull, isFields } from "../decode.ts";
import type { Usage } from "../runtimes/types.ts";
import type { GatewayAuth } from "./types.ts";

/**
 * The passthrough itself: which headers go to the provider and come back, the provider's key in
 * place of the caller's token, and the answer's token counts read on the side while its bytes go
 * back to the caller unchanged (an SSE stream chunk by chunk).
 */

/** Never passed on: the caller's own credentials, the connection's, and what a proxy in front added. */
const DROP_REQUEST = new Set([
  "host", "authorization", "x-api-key", "content-length", "connection", "keep-alive", "transfer-encoding", "te", "upgrade",
  "accept-encoding", "cookie", "origin", "referer", "forwarded", "proxy-authorization", "proxy-connection", "x-real-ip",
]);

/** The caller's headers as the provider gets them, with the provider's key. `anthropic-version` and `anthropic-beta` go on verbatim. */
export function upstreamHeaders(incoming: Headers, key: { apiKey?: string; auth: GatewayAuth }, opts: { dropContentType?: boolean } = {}): Headers {
  const out = new Headers();
  for (const [name, value] of incoming) {
    const n = name.toLowerCase();
    if (DROP_REQUEST.has(n) || n.startsWith("x-forwarded-") || n.startsWith("cf-") || n.startsWith("sec-")) continue;
    if (opts.dropContentType && n === "content-type") continue;
    out.set(name, value);
  }
  if (key.apiKey) {
    if (key.auth === "x-api-key") out.set("x-api-key", key.apiKey);
    else out.set("authorization", `Bearer ${key.apiKey}`);
  }
  return out;
}

const DROP_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie"]);

/** The provider's headers as the caller gets them: the body is re-framed here (and fetch already decoded it). */
export function downstreamHeaders(upstream: Headers, served: string): Headers {
  const out = new Headers();
  for (const [name, value] of upstream) if (!DROP_RESPONSE.has(name.toLowerCase())) out.set(name, value);
  out.set("x-space-gateway-served", served);
  return out;
}

type RawUsage = {
  input_tokens?: unknown; output_tokens?: unknown; cache_creation_input_tokens?: unknown; cache_read_input_tokens?: unknown;
  prompt_tokens?: unknown; completion_tokens?: unknown;
  prompt_tokens_details?: unknown; input_tokens_details?: unknown; prompt_cache_hit_tokens?: unknown;
};

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

const cachedOf = (details: unknown) => (isFields(details) ? n(details.cached_tokens) : 0);

/**
 * An answer's `usage` in either protocol's names (Anthropic's, OpenAI's), or undefined. Anthropic counts what it read
 * from its cache beside the input, OpenAI within it: there it is taken off the input, so that each token is counted
 * (and priced) once. DeepSeek has a name of its own for it in OpenAI's shape.
 */
export function readUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as RawUsage;
  const known = ["input_tokens", "output_tokens", "prompt_tokens", "completion_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].some((k) => k in u);
  if (!known) return undefined;
  const input = n(u.input_tokens) || n(u.prompt_tokens);
  const beside = n(u.cache_read_input_tokens);
  const details = n(u.input_tokens) ? u.input_tokens_details : u.prompt_tokens_details;
  const within = beside ? 0 : Math.min(input, cachedOf(details) || n(u.prompt_cache_hit_tokens));
  // Newer OpenAI models charge for what they write to the cache, and count that within the input too.
  const written = beside ? 0 : Math.min(input - within, isFields(details) ? n(details.cache_write_tokens) : 0);
  return {
    inputTokens: input - within - written,
    cacheWriteTokens: n(u.cache_creation_input_tokens) + written,
    cacheReadTokens: beside + within,
    outputTokens: n(u.output_tokens) || n(u.completion_tokens),
  };
}

/** Where an event of each protocol's stream has its usage. */
const USAGE_IN = {
  /** `message_start` carries the input counts (and a first output count), each `message_delta` the output count so far, and some providers send input counts there too. */
  messages: (ev: Fields) => (ev.type === "message_start" ? fieldsOrNull(ev.message)?.usage : ev.type === "message_delta" ? ev.usage : undefined),
  /** Chat Completions' last chunk, when the caller asked for it; the Response that Responses' last event holds. */
  openai: (ev: Fields) => fieldsOrNull(ev.response)?.usage ?? ev.usage,
};

/**
 * An SSE stream passed through unchanged, its usage read on the side. `onEnd` runs once, when the
 * stream ends or the caller goes away, with what was seen.
 */
export function tapStream(body: ReadableStream<Uint8Array>, protocol: keyof typeof USAGE_IN, onEnd: (usage: Usage | undefined) => void): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let pending = "";
  let usage: Usage | undefined;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    onEnd(usage);
  };
  const read = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data.startsWith("{")) return;
    let ev: Fields | null;
    try {
      ev = fieldsOrNull(JSON.parse(data));
    } catch {
      return;
    }
    const u = ev ? readUsage(USAGE_IN[protocol](ev)) : undefined;
    if (!u) return;
    // Counts in a later event replace the earlier ones (they are cumulative); a zero is "not said".
    usage = usage
      ? { inputTokens: u.inputTokens || usage.inputTokens, cacheWriteTokens: u.cacheWriteTokens || usage.cacheWriteTokens, cacheReadTokens: u.cacheReadTokens || usage.cacheReadTokens, outputTokens: u.outputTokens || usage.outputTokens }
      : u;
  };
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done: end } = await reader.read();
        if (end) {
          pending += decoder.decode();
          if (pending) read(pending.trimEnd());
          finish();
          controller.close();
          return;
        }
        controller.enqueue(value);
        pending += decoder.decode(value, { stream: true });
        let i: number;
        while ((i = pending.indexOf("\n")) >= 0) {
          read(pending.slice(0, i).replace(/\r$/, ""));
          pending = pending.slice(i + 1);
        }
      } catch (e) {
        finish();
        controller.error(e);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
}

/** The provider's own words on a refusal: `error.message` in either protocol's shape, else the start of the body. */
export function errorText(bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes.slice(0, 4096));
  try {
    const j = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    if (typeof j.error === "string") return j.error;
    if (typeof j.error?.message === "string") return j.error.message;
    if (typeof j.message === "string") return j.message;
  } catch {
    /* not JSON */
  }
  return text.trim().slice(0, 300) || "request failed";
}

/**
 * Whether a request carries what only the provider that made it can read, and another one would refuse: signed
 * thinking (Messages), sealed reasoning (Responses), the signature Gemini puts on a call (Chat Completions).
 */
export function carriesSealed(body: Fields): boolean {
  const any = (list: unknown, is: (x: Fields) => boolean) => Array.isArray(list) && list.some((x) => isFields(x) && is(x));
  return any(body.messages, (m) => any(m.content, (c) => c.type === "thinking" || c.type === "redacted_thinking") || any(m.tool_calls, (c) => c.extra_content !== undefined))
    || any(body.input, (x) => x.type === "reasoning" && Boolean(x.encrypted_content));
}
