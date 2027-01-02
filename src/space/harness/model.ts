/**
 * The harness's one way to a model: Anthropic Messages over SSE (`POST {base}/v1/messages`), at the model gateway,
 * DeepSeek, Anthropic or anything else that speaks it (docs/harness.md#the-model). A model that speaks one of OpenAI's
 * APIs instead is asked in that one (`wire.ts`); its answer is read here as the others are.
 *
 * Vendors differ in what they refuse and how they say it. What is learnt from a refusal (a smaller `max_tokens`, no
 * pictures, no thinking settings) is kept for the model as long as the client lives, so it costs one failed call.
 */
import { type Decoder, type Fields, fieldsOrNull, isFields, lenient, number, object, optional, string } from "../decode.ts";
import { classifyFailure, resetsAt, tooLong } from "../model/failure.ts";
import { fetchConfigured } from "../proxy-env.ts";
import { clip } from "../text.ts";
import type { TextApi } from "../gateway/types.ts";
import { chatWire } from "./chat-wire.ts";
import { responsesWire } from "./responses-wire.ts";
import { type Block, type ImageBlock, type Message, type ModelAnswer, type ModelClient, ModelError, type ModelErrorKind, type ModelRequest, type TextBlock, type TokenUsage, type ToolSpec } from "./types.ts";
import { isSealed, learnApi, plainName, sealIn, type Taught, type Wire, type WireMessage } from "./wire.ts";

/** `status` is null when nothing answered at all. */
export type ModelRetry = { attempt: number; maxRetries: number; delayMs: number; status: number | null; kind: ModelErrorKind; message: string };
export type ModelClientOptions = {
  /** With or without `/v1` at its end. */
  baseUrl: string;
  token: string;
  /** `ANTHROPIC_AUTH_TOKEN` is a bearer, `ANTHROPIC_API_KEY` an `x-api-key`, as Claude Code sends them. */
  auth: "bearer" | "x-api-key";
  /** The API of a model that does not speak Messages (`apisOf` in `wire.ts`). */
  apiOf?: (model: string) => TextApi;
  /** How often a request that failed before it said anything is sent again; 8 when absent, about a minute and a half in all. */
  retries?: number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Nothing at all on the line, not even a keep-alive, for this long: the connection is dead. 2 min when absent. */
  idleMs?: number;
  /** Keep-alives but no word of an answer, or no response at all, for this long. 10 min when absent: a full queue at DeepSeek takes minutes. */
  stallMs?: number;
  /** Told before each wait, for the person to see why nothing happens. */
  onRetry?: (retry: ModelRetry) => void;
  /** Told what the agent goes on without, for the person. */
  onNote?: (text: string) => void;
  /** The first wait; the others double it. For tests. */
  backoffMs?: number;
};

const MAX_WAIT_MS = 30_000;
/** A vendor that asks for a longer wait than this gets no retry: the person should hear it instead. */
const LONGEST_RETRY_AFTER_MS = 120_000;
/** Refusals of one request that are answered by a changed one; an MCP server may bring several tools that are refused one by one. */
const MAX_ADAPTATIONS = 12;
/** Tries more for an error whose words nobody knows: most pass, and the person should soon hear one that does not. */
const UNKNOWN_RETRIES = 2;
/** Tries more after one that failed when nothing had come for minutes. */
const SLOW_RETRIES = 1;

/**
 * A client for one address and key. The answer's events go to `onEvent` from the first word of content on, so an attempt
 * that failed before is not seen. A request is sent again by itself only while nothing was handed to `onEvent`; without
 * `onEvent` nobody saw the half answer, so it may always. A stream that breaks off later throws `network`: nothing of it
 * ran, and the caller may simply ask again.
 */
export function createModelClient(options: ModelClientOptions): ModelClient {
  const { token, auth, retries = 8, idleMs = 120_000, stallMs = 600_000, backoffMs = 500 } = options;
  const send = options.fetch ?? (fetchConfigured as (url: string, init: RequestInit) => Promise<Response>);
  const base = options.baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
  const headersFor = (wire: Wire | undefined) => ({
    "content-type": "application/json",
    accept: "text/event-stream",
    ...(wire ? {} : { "anthropic-version": "2023-06-01" }),
    ...(auth === "bearer" || wire ? { authorization: `Bearer ${token}` } : { "x-api-key": token }),
  });
  const learnt = new Map<string, Learnt>();

  const once = async (request: Asked, known: Learnt, onEvent: ((event: Fields) => void) | undefined, sent: () => void, progress: () => void): Promise<ModelAnswer> => {
    const watch = watchdog(request.signal, idleMs, stallMs);
    const wire = WIRES[request.api];
    try {
      const res = await watch.race(send(`${base}${wire?.path ?? "/v1/messages"}`, { method: "POST", headers: headersFor(wire), body: JSON.stringify(requestBody(request, known)), signal: watch.signal, ...({ timeout: false } as object) }));
      watch.heard();
      if (!res.ok) throw refusal(res.status, await watch.race(res.text()).catch(whenAborted), res.headers, token);
      if (!res.body) throw new Refusal("network", "the model service sent an empty response");
      const type = res.headers.get("content-type") ?? "";
      if (type !== "" && !type.includes("event-stream") && !type.includes("octet-stream")) return whole(await watch.race(res.text()), res, request, token);

      const answer = new AnswerBuilder(request.model);
      // Held back until there is content: a request that fails before it is sent again, and nobody should see two starts.
      let held: Fields[] | null = [];
      const pass = (event: Fields) => {
        if (!onEvent || event.type === "sealed") return;
        if (held && !String(event.type).startsWith("content_block") && event.type !== "message_delta") return void held.push(event);
        if (held) {
          sent();
          const first = held;
          held = null;
          for (const e of first) onEvent(e);
        }
        onEvent(event);
      };
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const events = new SseReader();
      const other = wire?.reader(request.model);
      const take = (came: Fields[]) => {
        for (const event of came) {
          if (event.type === "error") throw refusal(undefined, JSON.stringify(event), res.headers, token);
          answer.add(event);
          pass(event);
        }
      };
      try {
        while (!answer.done) {
          const { done, value } = await watch.race(reader.read());
          watch.heard();
          for (const data of done ? events.end() : events.push(value)) {
            if (data === "[DONE]") take(other?.end(true) ?? []);
            if (data === "[DONE]" || answer.done) continue;
            const event = parsed(data);
            if (!event) throw new Refusal("network", "the model service sent a line that is not JSON");
            if (event.type === "error" || (event.type === undefined && event.error)) throw refusal(undefined, data, res.headers, token);
            if (event.type !== "ping") {
              watch.progress();
              progress();
            }
            take(other ? other.read(event) : [event]);
          }
          if (done) {
            take(other?.end(false) ?? []);
            break;
          }
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
      if (!answer.ended) throw new Refusal("network", answer.empty ? "the model service closed the connection without an answer" : "the answer broke off before its end");
      return checked(answer.finish(), request);
    } finally {
      watch.end();
    }
  };

  return {
    async answer(plain, onEvent) {
      const request: Asked = { ...plain, api: options.apiOf?.(plain.model) ?? "messages" };
      const known = learnt.get(request.model) ?? { badImages: new Map<string, string>(), badTools: new Set<string>(), refused: new Set<string>(), without: new Set<string>() };
      learnt.set(request.model, known);
      let delivered = false;
      const refusals = { all: 0, pictures: 0 };
      let unknown = 0;
      let slow = 0;
      for (let attempt = 1; ; ) {
        if (request.signal.aborted) throw new ModelError("aborted", "stopped");
        let last = performance.now();
        try {
          return await once(
            request,
            known,
            onEvent,
            () => {
              delivered = true;
            },
            () => {
              last = performance.now();
            },
          );
        } catch (e) {
          if (request.signal.aborted) throw new ModelError("aborted", "stopped");
          const failure = e instanceof Refusal ? e : e instanceof ModelError ? new Refusal(e.kind, e.message, e.status) : unreachable(e, token);
          if (failure.kind === "overflow") learnWindow(request, failure.message);
          if (!delivered && refusals.all < MAX_ADAPTATIONS && adapt(failure, request, known, refusals, options.onNote)) {
            refusals.all++;
            continue;
          }
          const again = failure.kind === "rate" || failure.kind === "overloaded" || failure.kind === "network" || failure.kind === "other";
          // By the clock: a vendor with a full queue closes the line itself after ten minutes.
          const waited = performance.now() - last >= Math.min(idleMs, stallMs);
          const left = Math.min(waited ? SLOW_RETRIES - slow++ : retries, failure.kind === "other" ? UNKNOWN_RETRIES - unknown++ : retries);
          const maxRetries = Math.min(retries, attempt - 1 + left);
          const wait = Math.max(failure.retryAfterMs ?? 0, backoff(attempt, backoffMs));
          if (delivered || !again || attempt > maxRetries || wait > LONGEST_RETRY_AFTER_MS) throw new ModelError(failure.kind, failure.message, failure.status);
          options.onRetry?.({ attempt, maxRetries, delayMs: Math.round(wait), status: failure.status ?? null, kind: failure.kind, message: failure.message });
          await sleep(wait, request.signal);
          attempt++;
        }
      }
    },
  };
}

const backoff = (attempt: number, first: number): number => Math.min(MAX_WAIT_MS, first * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done, fail) => {
    const stop = () => {
      clearTimeout(timer);
      fail(new ModelError("aborted", "stopped"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      done();
    }, ms);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

const whenAborted = (e: unknown): string => {
  if (e instanceof ModelError) throw e;
  return "";
};

/** Ends a wait at once when the person stops or the line goes quiet, whatever the fetch underneath does about its signal. */
function watchdog(outer: AbortSignal, idleMs: number, stallMs: number) {
  const inner = new AbortController();
  let fail: (e: ModelError) => void = () => {};
  const failed = new Promise<never>((_, reject) => {
    fail = reject;
  });
  failed.catch(() => {});
  const give = (e: ModelError) => {
    fail(e);
    inner.abort();
  };
  const stop = () => give(new ModelError("aborted", "stopped"));
  if (outer.aborted) stop();
  else outer.addEventListener("abort", stop, { once: true });
  const seconds = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);
  const stalled = () => give(new Refusal("network", `the model service gave no answer for ${seconds(stallMs)}`));
  const quiet = () => give(new Refusal("network", `the connection to the model service was silent for ${seconds(idleMs)}`));
  let stall = setTimeout(stalled, stallMs);
  let idle: Timer | undefined;
  return {
    signal: inner.signal,
    race: <T>(p: Promise<T>): Promise<T> => Promise.race([p, failed]),
    /** Bytes came. */
    heard() {
      clearTimeout(idle);
      idle = setTimeout(quiet, idleMs);
    },
    /** A piece of the answer came. */
    progress() {
      clearTimeout(stall);
      stall = setTimeout(stalled, stallMs);
    },
    end() {
      clearTimeout(idle);
      clearTimeout(stall);
      outer.removeEventListener("abort", stop);
      inner.abort();
    },
  };
}

// ---------------------------------------------------------------- the request

const WIRES: Partial<Record<TextApi, Wire>> = { chat: chatWire, responses: responsesWire };
/** A request and the API it goes through. */
type Asked = ModelRequest & { api: TextApi };

/** Refusals of one request until now that were answered by a changed one; `pictures`: those about a bad picture. */
type Refusals = { all: number; pictures: number };

/** What a model's refusals taught about it. */
type Learnt = Taught & {
  /** Mistral takes call ids of nine letters and digits alone. */
  nineIds?: boolean;
  maxTokens?: number;
  /** Its vendor counts the answer's room into this window. `scale`: its count of an input for each token of our estimate. */
  shared?: { window: number; scale: number };
  /** It takes no pictures at all. */
  noImages?: boolean;
  /** So many pictures it takes in one request; only the latest are sent. */
  images?: number;
  /** Pictures it refused, by their data, with the note that stands in their place. */
  badImages: Map<string, string>;
  /** Names of MCP tools it refused, mostly for their schema. */
  badTools: Set<string>;
  /** It refuses `thinking` and `output_config`, or what the OpenAI APIs have for them. */
  plain?: boolean;
  /** Signatures of thinking it did not take back: another model wrote them, or what stood before them was edited. */
  refused: Set<string>;
  /** It wants the thinking of every earlier answer, and some have none: first an empty one is put there, then thinking is turned off. */
  missing?: "filled" | "off";
};

const claude = (model: string): boolean => /^(claude|opus|sonnet|haiku|fable|mythos)\b/i.test(plainName(model));
/** Claude up to 4.5 thinks by a budget; the newer ones refuse one. */
const claudeByBudget = (model: string): boolean => /^claude-(3|(opus|sonnet|haiku)-4(-[015])?(-\d{8})?$)/i.test(plainName(model));

/** How long the answer may be. Next to a long conversation less is left; where that is too little, the vendor says that it is an overflow. */
function outputLimit({ messages, system, tools, maxTokens }: ModelRequest, { maxTokens: most = Number.POSITIVE_INFINITY, shared }: Learnt): number {
  const limit = Math.min(maxTokens, most);
  const room = shared ? shared.window - Math.round(estimateTokens(messages, system, tools) * shared.scale) - 1000 : limit;
  return room < 4096 ? limit : Math.min(limit, room);
}

const toolsFor = (request: ModelRequest, known: Learnt): ToolSpec[] => request.tools.filter((t) => !known.badTools.has(t.name));

function requestBody(request: Asked, known: Learnt): Fields {
  const maxTokens = outputLimit(request, known);
  const tools = toolsFor(request, known);
  const other = WIRES[request.api];
  if (other) return other.body({ model: request.model, maxTokens, system: request.system.filter((s) => s.trim()).map((s) => s.toWellFormed()), messages: wireMessages(request, known), tools, effort: request.effort, taught: known });
  const system: Fields[] = request.system.filter((s) => s.trim()).map((text) => ({ type: "text", text: text.toWellFormed() }));
  const messages = wireMessages(request, known);
  // Claude caches only up to these marks, at most four; vendors with a cache of their own ignore them. Tools come before
  // the system prompt, so its marks cover them: one before the part that changes, one at the end. The last two of the
  // person's messages: the first is found again by the next request, however many blocks this answer adds.
  const mark = (block: Fields | undefined) => {
    if (block) block.cache_control = { type: "ephemeral" };
  };
  if (system.length > 1) mark(system.at(-2));
  mark(system.at(-1));
  for (const message of messages.filter((m) => m.role === "user").slice(-2)) mark(message.content.at(-1));
  return {
    model: request.model.replace(/\[1m\]$/i, ""),
    max_tokens: maxTokens,
    ...(system.length ? { system } : {}),
    messages,
    ...(tools.length ? { tools: tools.map(({ name, description, input_schema }) => ({ name, description, input_schema })) } : {}),
    stream: true,
    ...(known.plain ? {} : thinking({ ...request, maxTokens }, known)),
  };
}

function thinking({ model, effort, maxTokens }: ModelRequest, known: Learnt): Fields {
  if (known.missing === "off") return { thinking: { type: "disabled" } };
  if (!claude(model)) return effort ? { thinking: { type: "enabled" }, output_config: { effort } } : {};
  if (claudeByBudget(model)) {
    const budget = effort && { low: 4_000, medium: 10_000, high: 20_000, xhigh: 32_000, max: 48_000 }[effort];
    return budget && maxTokens > 2048 ? { thinking: { type: "enabled", budget_tokens: Math.min(budget, maxTokens - 1024) } } : {};
  }
  // `xhigh` came with 4.7. The thinking's text is left out by default, which looks like a long silence.
  const level = effort === "xhigh" && /-4-6\b/.test(plainName(model)) ? "high" : effort;
  return { thinking: { type: "adaptive", display: "summarized" }, ...(level ? { output_config: { effort: level } } : {}) };
}

/** JSON with half a character in it (a text cut within an emoji) is refused as invalid. */
function wellFormed(value: unknown): unknown {
  if (typeof value === "string") return value.toWellFormed();
  if (Array.isArray(value)) return value.map(wellFormed);
  return isFields(value) ? Object.fromEntries(Object.entries(value).map(([key, v]) => [key.toWellFormed(), wellFormed(v)])) : value;
}

/** The API takes letters, digits, `_` and `-` in the names and ids of calls. */
const plainWord = (s: string): string => s.replace(/[^\w-]/g, "_");
/** OpenAI takes ids of 64 characters, and some vendors give longer ones. */
const shortId = (s: string, known: Learnt): string => known.nineIds ? (/^[a-zA-Z0-9]{9}$/.test(s) ? s : new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0, 9)) : (s.length <= 64 ? s : `${s.slice(0, 47)}_${new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0, 16)}`);

/**
 * The conversation as this model takes it. What a vendor would refuse (half a character, a tool name or call id with
 * other signs, an id used before) is put right here and not in the session: a refused request would be refused again
 * with every later message, and stored conversations hold such things already. The same messages always give the same,
 * whatever comes after them, or the vendor's cache is lost.
 */
function wireMessages({ messages, model, api }: Asked, known: Learnt): WireMessage[] {
  const other = api !== "messages";
  const isClaude = !other && claude(model);
  /**
   * Pictures at the beginning that are left out because the model takes only so many: as many as half of what it takes at
   * once, for each time the cache of all that comes after them is lost.
   */
  let older = 0;
  if (known.images !== undefined) {
    const many = messages.flatMap((m) => m.content.flatMap(picturesIn)).filter((data) => !known.badImages.has(data)).length - known.images;
    const half = Math.max(1, Math.floor(known.images / 2));
    older = Math.ceil(many / half) * half;
  }
  const image = (b: TextBlock | ImageBlock): Fields => {
    if (b.type === "text") return { type: "text", text: b.text.toWellFormed() };
    if (known.noImages) return { type: "text", text: "[a picture was here; this model cannot see pictures]" };
    const bad = known.badImages.get(b.source.data);
    if (bad !== undefined) return { type: "text", text: bad };
    if (older-- > 0) return { type: "text", text: `[an earlier picture was left out here: the model service takes ${known.images} at most. Open it again if you need it.]` };
    return { ...b };
  };
  const taken = new Set<string>();
  /** The ids of the last answer's calls, for the results that follow it: some vendors begin again with `call_0` in every answer. */
  let ids = new Map<string, string>();
  const wireId = (id: string): string => (other ? shortId(id.toWellFormed(), known) : plainWord(id));
  const newId = (id: string): string => {
    const wanted = wireId(id) || "call";
    let free = wanted;
    for (let n = 2; taken.has(free); n++) free = known.nineIds ? wireId(`${id}_${n}`) : `${wanted}_${n}`;
    taken.add(free);
    ids.set(id, free);
    return free;
  };
  const wire = (block: Block): Fields[] => {
    switch (block.type) {
      case "text":
        return block.text.trim() ? [{ type: "text", text: block.text.toWellFormed() }] : [];
      case "image":
        return [image(block)];
      case "thinking": {
        const sealed = isSealed(block.signature);
        if (other) {
          // Only what this model itself gave in this API: the thinking of another one is nothing it can use.
          const seal = known.refused.has(block.signature ?? "") ? null : sealIn(block.signature);
          return seal?.api === api && seal.model === model ? [{ type: "sealed", seal, thinking: block.thinking.toWellFormed() }] : [];
        }
        const signature = sealed ? "" : (block.signature ?? "");
        if (signature ? known.refused.has(signature) : isClaude || (sealed && !block.thinking.trim())) return [];
        return [{ type: "thinking", thinking: signature ? block.thinking : block.thinking.toWellFormed(), signature }];
      }
      case "redacted_thinking":
        return isClaude && !known.refused.has(block.data) ? [{ ...block }] : [];
      case "tool_use": {
        const raw = unparsedInput(block.input);
        // The broken text itself teaches the model nothing and may be a whole file: its beginning is enough to know the call by.
        const input = raw !== null ? { [UNPARSED]: clip(raw, 300) } : isFields(block.input) ? block.input : { value: block.input };
        return [{ type: "tool_use", id: newId(block.id), name: plainWord(block.name).slice(0, 64) || "unknown_tool", input: wellFormed(input) }];
      }
      case "tool_result": {
        const content = typeof block.content === "string" ? block.content.toWellFormed() : block.content.filter((b) => b.type !== "text" || b.text.trim()).map(image);
        // Claude refuses a result that has the flag and a picture.
        const flagged = block.is_error && !(typeof content !== "string" && content.some((b) => b.type === "image"));
        const said = block.is_error && !(isClaude && flagged) ? saidAsError(content) : content;
        return [{ type: "tool_result", tool_use_id: ids.get(block.tool_use_id) ?? wireId(block.tool_use_id), content: said.length ? said : "(no output)", ...(flagged ? { is_error: true } : {}) }];
      }
    }
  };
  return messages.map((message) => {
    if (message.role === "assistant") ids = new Map();
    const content = message.content.flatMap(wire);
    if (!other && known.missing === "filled" && message.role === "assistant" && !content.some((b) => b.type === "thinking")) content.unshift({ type: "thinking", thinking: "", signature: "" });
    // Something must stand there when every block fell away, or two of the person's messages meet.
    return { role: message.role, content: content.some((b) => b.type !== "sealed") ? content : [{ type: "text", text: message.role === "assistant" ? "(no answer)" : "(empty)" }] };
  });
}

/** The data of the pictures in a block, also in one that was made for the wire. */
function picturesIn(block: Block | Fields): string[] {
  if (block.type === "tool_result" && Array.isArray(block.content)) return block.content.flatMap(picturesIn);
  const data = block.type === "image" ? fieldsOrNull(block.source)?.data : undefined;
  return typeof data === "string" ? [data] : [];
}

/** DeepSeek ignores `is_error` (its API guide, read 2026-12-30), so the text itself must say it. */
function saidAsError(content: string | Fields[]): string | Fields[] {
  if (typeof content === "string") return /^\W{0,3}(error|failed)\b/i.test(content) || /^<\w*error/i.test(content) ? content : `Error: ${content || "the call failed and said nothing"}`;
  const first = content[0];
  if (first?.type !== "text") return [{ type: "text", text: "Error:" }, ...content];
  return [{ type: "text", text: saidAsError(String(first.text)) }, ...content.slice(1)];
}

/** The model takes no pictures at all, unlike "does not support image format bmp". */
const TAKES_NO_IMAGES =
  /unknown variant .?image|expected .{0,16}\btext\b|(?:not|n't) support (?:any )?(?:images?|vision|multimodal|pictures?)(?:[ _-](?:inputs?|urls?|content))?(?![\w/]|.{0,3}(?:format|type|media|larger|bigger|over|above|of) )|(?:images|vision|multimodal|image[ _-](?:inputs?|urls?|content)) (?:is|are) (?:not|only) supported|that support image|not a (?:vision|multimodal)|at most 0 image|text[- ]only|不支持.{0,6}(?:图片|图像|视觉|多模态)(?!.{0,4}(?:格式|类型|大小|尺寸))/i;
/** A text model behind Chat Completions, where a content with a picture is a list. */
const WANTS_TEXT = /\bcontent\b.{0,20}must be a string/i;
/** They are too many, or too many to be this large. */
const TOO_MANY_IMAGES = /too many (?:images|pictures)|many-image|(?:at most|maximum of|up to|more than|limit of) (\d+) (?:images?|pictures?)\b|(?:number|count) of (?:images|pictures)|(?:图片|图像).{0,3}数量/i;
/** "messages.8.content.1.image.source", "messages.2.content.0.tool_result.content.1.image.source". */
const PLACE = /messages[.[](\d+)\]?\.content[.[](\d+)\]?(?:(?:\.tool_result)?\.content[.[](\d+))?/;

/** Leaves out what a refusal about pictures is about: all from now on, the oldest, or the bad one. False when the request holds none. */
function dropImages(said: string, request: Asked, known: Learnt, before: Refusals): boolean {
  const messages = wireMessages(request, known);
  const byMessage = messages.map((m) => m.content.flatMap(picturesIn));
  const all = byMessage.flat();
  if (!all.length) return false;
  if (TAKES_NO_IMAGES.test(said) || (request.api === "chat" && WANTS_TEXT.test(said))) {
    known.noImages = true;
    return true;
  }
  const many = TOO_MANY_IMAGES.exec(said);
  if (many && all.length > 1) {
    // "Too many images in request: 11 > 10".
    const most = Number(many[1] ?? /\d+\s*>\s*(\d+)/.exec(said)?.[1]);
    known.images = most > 0 && most < all.length ? most : Math.floor(all.length / 2);
    return true;
  }
  // The places that OpenAI's APIs name are those in their own shape.
  const place = request.api === "messages" ? PLACE.exec(said) : null;
  const block = place ? messages[Number(place[1])]?.content[Number(place[2])] : undefined;
  const inner: unknown = place?.[3] && Array.isArray(block?.content) ? block.content[Number(place[3])] : block;
  const named = isFields(inner) ? picturesIn(inner) : [];
  // Without a place it is most likely among the last ones: the vendor took the others before. The turn must not end for
  // a picture, so all that are left go when the third refusal names none, and at the last try.
  const lastTry = before.all === MAX_ADAPTATIONS - 1;
  const bad = named.length && !lastTry ? named : before.pictures > 1 || lastTry ? all : (byMessage.findLast((pictures) => pictures.length) ?? []);
  before.pictures++;
  const reason = clip(said.replace(/^messages[.[]\S*:\s*/, "").replace(/\s*\(HTTP \d+\)$/, "").replace(/\.$/, ""), 200);
  for (const data of bad) known.badImages.set(data, `[the model service refused this picture, so it was left out here: ${reason}. A smaller copy or another format may work.]`);
  return true;
}

/** Changes what is sent from now on by what the refusal says; false when the same request would fail again. */
function adapt(failure: Refusal, request: Asked, known: Learnt, before: Refusals, note?: (text: string) => void): boolean {
  if (failure.kind !== "bad_request" && failure.kind !== "overflow") return false;
  const said = failure.message;
  const sentMax = outputLimit(request, known);

  // "input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000"; "maximum context length is 131072
  // tokens. However, you requested 140000 tokens (100000 in the messages, 40000 in the completion)"; vLLM: "… and your
  // request has 6000 input tokens"; OpenRouter: "(5000 of text input, 900 of tool input, 32000 in the output)".
  const sum = /(\d+)\s*\+\s*(\d+)\s*>\s*(\d+)/.exec(said);
  const window = /maximum context length is (\d+)/i.exec(said);
  const input = [...said.matchAll(/(\d+) (?:in the messages|input tokens|of \w+ input)/gi)].reduce((n, m) => n + Number(m[1]), 0);
  const fit = sum ? { window: Number(sum[3]), input: Number(sum[1]) } : window && input ? { window: Number(window[1]), input } : null;
  if (fit) {
    const room = fit.window - fit.input - 1000;
    if (room < 4096 || room >= sentMax) return false;
    known.shared = { window: fit.window, scale: fit.input / estimateTokens(request.messages, request.system, request.tools) };
    return true;
  }
  if (failure.kind === "overflow") return false;

  // "max_tokens: 64000 > 32000, which is the maximum allowed"; "the valid range of max_tokens is [1, 8192]".
  const most = /max_(?:completion_|output_)?tokens\D{0,20}\d+\s*>\s*(\d+)/i.exec(said) ?? /max_(?:completion_|output_)?tokens[^[]{0,80}\[\s*\d+\s*,\s*(\d+)\s*\]/i.exec(said) ?? /max_(?:completion_|output_)?tokens[\s\S]{0,60}?(?:at most|less than or equal to|<=|maximum(?: value)?(?: is| of)?)\s*[`'"]?(\d+)/i.exec(said);
  if (most && Number(most[1]) > 0 && Number(most[1]) < sentMax) {
    known.maxTokens = Number(most[1]);
    return true;
  }

  // "tools.3.custom.input_schema: …", "Invalid schema for function 'mcp__x__y': …": somebody else's tool must not end the conversation.
  // Gemini has all functions in its one tool.
  const at = /function_declarations[.[](\d+)/.exec(said) ?? /\btools[.[](\d+)/.exec(said);
  const called = /\bfunction '([^']+)'/.exec(said)?.[1];
  const tool = at ? toolsFor(request, known)[Number(at[1])] : called ? toolsFor(request, known).find((t) => t.name === called) : undefined;
  if (tool?.name.startsWith("mcp__")) {
    known.badTools.add(tool.name);
    note?.(`the model service does not take the tool ${tool.name}, so the agent works without it: ${said}`);
    return true;
  }

  // "Tool call id was toolu_01… but must be a-z, A-Z, 0-9, with a length of 9."
  if (request.api !== "messages" && /call id.{0,100}length of 9\b/i.test(said) && !known.nineIds) {
    known.nineIds = true;
    return true;
  }

  const blocks = request.messages.flatMap((m) => m.content);
  const signatures = blocks.flatMap((b) => (b.type === "thinking" && b.signature ? [b.signature] : b.type === "redacted_thinking" ? [b.data] : [])).filter((s) => !known.refused.has(s));
  const forget = () => {
    for (const s of signatures) known.refused.add(s);
  };
  if (request.api !== "messages" && learnApi(said, request.api, request, known, signatures.some(isSealed), forget)) return true;
  if ((/image|\bvision|multimodal|picture|图片|图像/i.test(said) || (request.api === "chat" && WANTS_TEXT.test(said))) && dropImages(said, request, known, before)) return true;
  if (/thinking|reasoning/i.test(said)) {
    if (/pass(?:ed)? back|must be (?:provided|included)|is missing|expected.{0,20}thinking/i.test(said) && !/signature/i.test(said)) {
      if (known.missing === "off") return false;
      known.missing = known.missing === "filled" || claude(request.model) ? "off" : "filled";
      return true;
    }
    if (/signature|prefix|modified|encrypted|decrypt|conversation/i.test(said) && signatures.length) {
      forget();
      return true;
    }
  }
  if (/thinking|output_config|effort|budget_tokens/i.test(said) && !known.plain) {
    known.plain = true;
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- the answer

/** The key under which a tool call's input is kept as text when it is no JSON: broken, or cut at the output limit. */
const UNPARSED = "_unparsed_input";

/** The text of an input that could not be read, null for any other. */
export function unparsedInput(input: unknown): string | null {
  if (!isFields(input)) return null;
  const raw = input[UNPARSED];
  return typeof raw === "string" && Object.keys(input).length === 1 ? raw : null;
}

/** For the model, instead of running the call: what was wrong with its input and what to do. `cut`: the answer ended at the output limit. Null when the input was read. */
export function unparsedMessage(tool: string, input: unknown, cut = false): string | null {
  const raw = unparsedInput(input);
  if (raw === null) return null;
  return cut
    ? `Error: this ${tool} call was cut off at the output limit after ${raw.length.toLocaleString("en-US")} characters, so nothing was run. Do it in smaller steps: for a long file, Write its first part, then add the other parts with Edit. Send one call at a time.`
    : `Error: the input of this ${tool} call is not valid JSON, so nothing was run. It ended with: ${JSON.stringify(raw.slice(-80))}. Send the call again with one complete JSON object; escape quotes, backslashes and line breaks inside strings.`;
}

/** Reads a tool call's input; what models get wrong in JSON strings (raw line breaks, `\d`) is mended, a missing end is not: half a file must not be written. */
function toolInput(json: string): unknown {
  for (const source of [() => json, () => mendStrings(json)]) {
    try {
      const value: unknown = JSON.parse(source());
      if (isFields(value)) return value;
      if (value === null) return {};
      const inner: unknown = typeof value === "string" ? JSON.parse(value) : null;
      if (isFields(inner)) return inner;
    } catch {}
  }
  return { [UNPARSED]: json };
}

function mendStrings(json: string): string {
  let out = "";
  let inside = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i]!;
    if (!inside) {
      inside = c === '"';
      out += c;
    } else if (c === "\\") {
      const next = json[i + 1] ?? "";
      const valid = next === "u" ? /^[0-9a-f]{4}$/i.test(json.slice(i + 2, i + 6)) : next !== "" && '"\\/bfnrt'.includes(next);
      out += valid ? c + next : "\\\\";
      if (valid) i++;
    } else if (c < " ") out += `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
    else {
      inside = c !== '"';
      out += c;
    }
  }
  return out;
}

/** Its place is that of its event; half a step for a block that only holds a seal. */
type Part = { type: string; text: string; signature: string; id: string; name: string; json: string; input: unknown; data: string };
const count = lenient(optional(number));
const usageFields = object({ input_tokens: count, output_tokens: count, cache_read_input_tokens: count, cache_creation_input_tokens: count });
const text: Decoder<string> = (raw) => (typeof raw === "string" ? raw : "");
const partStart = object({ type: string, text, thinking: text, signature: text, id: text, name: text, data: text });
const partDelta = object({ type: text, text, thinking: text, signature: text, partial_json: text });
const PART_OF: Record<string, string> = { text_delta: "text", thinking_delta: "thinking", signature_delta: "thinking", input_json_delta: "tool_use" };

/** Puts an answer together from its events. A vendor that leaves out an index or a block's start is read all the same. */
class AnswerBuilder {
  private parts = new Map<number, Part>();
  private last = 0;
  private id = "";
  private stop: string | null = null;
  private usage: TokenUsage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  done = false;
  constructor(private model: string) {}

  /** The vendor said how it ended; `message_stop` itself is sometimes missing. */
  get ended(): boolean {
    return this.done || this.stop !== null;
  }
  get empty(): boolean {
    return this.parts.size === 0;
  }

  add(event: Fields): void {
    switch (event.type) {
      case "message_start": {
        const message = fieldsOrNull(event.message);
        this.id = text(message?.id, "id") || this.id;
        this.model = text(message?.model, "model") || this.model;
        this.count(message?.usage);
        break;
      }
      case "content_block_start": {
        const raw = fieldsOrNull(event.content_block);
        if (typeof raw?.type !== "string") break;
        const start = partStart(raw, "content_block");
        this.last = typeof event.index === "number" ? event.index : this.parts.size;
        this.parts.set(this.last, { type: start.type, text: start.text || start.thinking, signature: start.signature, id: start.id, name: start.name, json: "", input: raw.input, data: start.data });
        break;
      }
      case "content_block_delta": {
        const raw = fieldsOrNull(event.delta);
        if (!raw) break;
        const delta = partDelta(raw, "delta");
        const type = PART_OF[delta.type];
        if (!type) break;
        const index = typeof event.index === "number" ? event.index : this.last;
        const part = this.parts.get(index) ?? { type, text: "", signature: "", id: "", name: "", json: "", input: undefined, data: "" };
        this.parts.set(index, part);
        this.last = index;
        part.text += delta.text || delta.thinking;
        part.signature += delta.signature;
        part.json += delta.partial_json;
        break;
      }
      case "sealed": {
        const index = Number(event.index);
        const part = this.parts.get(index) ?? { type: "thinking", text: "", signature: "", id: "", name: "", json: "", input: undefined, data: "" };
        part.signature = String(event.signature);
        this.parts.set(index, part);
        break;
      }
      case "message_delta": {
        const reason = fieldsOrNull(event.delta)?.stop_reason;
        if (typeof reason === "string") this.stop = reason;
        this.count(event.usage);
        break;
      }
      case "message_stop":
        this.done = true;
    }
  }

  /** The last figure said wins, but a gateway that ends with zeros does not wipe out what it began with. */
  private count(raw: unknown): void {
    if (!isFields(raw)) return;
    const said = usageFields(raw, "usage");
    for (const key of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] as const) if (said[key]) this.usage[key] = said[key];
  }

  finish(): ModelAnswer {
    const ids = new Set<string>();
    const content = [...this.parts.entries()]
      .sort(([a], [b]) => a - b)
      .flatMap(([, part]): Block[] => {
        if (part.type === "text") return part.text ? [{ type: "text", text: part.text }] : [];
        if (part.type === "thinking") return part.text || part.signature ? [{ type: "thinking", thinking: part.text, ...(part.signature ? { signature: part.signature } : {}) }] : [];
        if (part.type === "redacted_thinking") return [{ type: "redacted_thinking", data: part.data }];
        if (part.type !== "tool_use") return [];
        const id = part.id && !ids.has(part.id) ? part.id : `call_${crypto.randomUUID().replaceAll("-", "")}`;
        ids.add(id);
        return [{ type: "tool_use", id, name: part.name, input: part.json.trim() ? toolInput(part.json) : isFields(part.input) ? part.input : {} }];
      });
    return { id: this.id || `msg_${crypto.randomUUID()}`, model: this.model, content, stopReason: stopReason(this.stop, content), usage: this.usage };
  }
}

function stopReason(said: string | null, content: Block[]): ModelAnswer["stopReason"] {
  switch (said) {
    // Some gateways say `end_turn` after a tool call, or `tool_use` with none: the content decides.
    case "end_turn":
    case "tool_use":
    case null:
      return content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
    case "max_tokens":
    case "model_context_window_exceeded":
    case "length":
      return "max_tokens";
    case "stop_sequence":
    case "refusal":
      return said;
    default:
      return "other";
  }
}

/** Some vendors cut a request that is too long to size and answer nothing, instead of refusing it. */
function checked(answer: ModelAnswer, request: ModelRequest): ModelAnswer {
  const said = answer.content.some((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
  const input = answer.usage.input_tokens + answer.usage.cache_read_input_tokens + answer.usage.cache_creation_input_tokens;
  if (answer.stopReason === "max_tokens" && !said && answer.usage.output_tokens < 16 && input > 0.95 * contextWindow(request.model)) throw new Refusal("overflow", "the conversation fills the model's whole context");
  return answer;
}

/** A gateway that ignored `stream: true`: the whole message as one JSON, or an error said with a 200. */
function whole(body: string, res: Response, request: Asked, token: string): ModelAnswer {
  const message = parsed(body);
  const other = WIRES[request.api];
  if (other) {
    const events = (message && other.reader(request.model).whole(message)) ?? [];
    const failed = events.find((e) => e.type === "error");
    if (!events.length || failed) throw refusal(undefined, failed ? JSON.stringify(failed) : body, res.headers, token);
    const answer = new AnswerBuilder(request.model);
    for (const event of events) answer.add(event);
    return checked(answer.finish(), request);
  }
  if (!message || !Array.isArray(message.content)) throw refusal(undefined, body, res.headers, token);
  const answer = new AnswerBuilder(request.model);
  answer.add({ type: "message_start", message });
  message.content.forEach((content_block, index) => {
    answer.add({ type: "content_block_start", index, content_block });
  });
  answer.add({ type: "message_delta", delta: { stop_reason: message.stop_reason ?? "end_turn" } });
  return checked(answer.finish(), request);
}

function parsed(json: string): Fields | null {
  try {
    return fieldsOrNull(JSON.parse(json));
  } catch {
    return null;
  }
}

/** Server-sent events: the data of each, whatever the line ends are and wherever the chunks were cut. */
class SseReader {
  private decoder = new TextDecoder();
  private rest = "";
  private data: string[] = [];

  push(chunk: Uint8Array): string[] {
    return this.lines(this.decoder.decode(chunk, { stream: true }));
  }
  end(): string[] {
    return this.lines(`${this.decoder.decode()}\n\n`);
  }
  private lines(more: string): string[] {
    const lines = (this.rest + more).split("\n");
    this.rest = lines.pop()!;
    const out: string[] = [];
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.startsWith("data:")) this.data.push(line.slice(line[5] === " " ? 6 : 5));
      else if (line === "" && this.data.length) {
        out.push(this.data.join("\n"));
        this.data = [];
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------- failures

class Refusal extends ModelError {
  constructor(
    kind: ModelErrorKind,
    message: string,
    status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(kind, message, status);
  }
}

/** Overflow as vendors say it, besides what model/failure.ts knows. */
const OVERFLOW =
  /request_too_large|exceeds? max(?:imum)? length|exceeds the (?:available )?context|context size (?:has been |was )?exceeded|input token count.*exceeds|maximum prompt length|reduce the length of (?:the |your )?(?:messages|input|prompt)|longer than the model'?s context|exceeded model token limit|prompt has [\d,]+ tokens|context_length_exceeded|model_context_window_exceeded|exceed context limit|input length.{0,40}(?:exceed|too long)|输入.{0,12}(?:过长|超出|超过)|超出.{0,8}(?:最大|上下文).{0,8}(?:长度|限制)/i;

/** Never says the key: an error is shown, logged and sent to other sessions. */
function withoutSecrets(message: string, token: string): string {
  const cleaned = token.length > 3 ? message.replaceAll(token, "[key]") : message;
  return cleaned.replace(/\bsk-[\w-]{8,}/g, "[key]").replace(/(bearer\s+)[\w.~+/=-]{12,}/gi, "$1[key]");
}

/** Gemini's OpenAI address puts its error into a list. */
function refused(body: string): Fields | null {
  try {
    const json: unknown = JSON.parse(body);
    return fieldsOrNull(Array.isArray(json) ? json[0] : json);
  } catch {
    return null;
  }
}

/** FastAPI (vLLM, Mistral) says what is wrong as a list: `[{ loc: ["body", "stream_options"], msg: "Extra inputs are not permitted" }]`. */
function wordsIn(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(wordsIn).filter(Boolean).join("; ");
  const f = fieldsOrNull(v);
  if (!f) return "";
  const said = wordsIn(f.msg ?? f.message ?? f.detail);
  return said && Array.isArray(f.loc) ? `${f.loc.join(".")}: ${said}` : said;
}

function refusal(status: number | undefined, body: string, headers: Headers, token: string): Refusal {
  const json = refused(body);
  const error = fieldsOrNull(json?.error) ?? json;
  const words = [error?.message, json?.message, json?.error, json?.detail].map(wordsIn).find((v) => v.trim());
  const page = words ? /^\s*<(?:!doctype|html|head|body)\b/i.test(words) : !json && /^\s*</.test(body);
  const said = withoutSecrets((page ? "" : (words ?? (json ? "" : body))).replace(/\s+/g, " ").trim(), token).slice(0, 600);
  const code = [error?.type, error?.code].filter((v) => typeof v === "string" || typeof v === "number").join(" ");
  // Inside a stream that began with a 200, a gateway passes the vendor's own status on as the code.
  const meant = status ?? (/^[45]\d\d$/.test(String(error?.code)) ? Number(error?.code) : undefined);
  const kind = kindOf(meant, `${said} ${code}`);
  const message = said || (page ? "the model service answered with a web page" : code ? `the model service answered ${code}` : "the model service gave no reason");
  const reset = resetsAt(said);
  const after = retryAfter(headers) ?? (reset === undefined ? undefined : reset - Date.now());
  // "Quota exceeded, retry in 20 s" is a limit per minute, whatever it is called.
  return new Refusal(kind === "quota" && meant === 429 && after !== undefined && after <= 60_000 ? "rate" : kind, status === undefined ? message : `${message} (HTTP ${status})`, status, after);
}

function kindOf(status: number | undefined, words: string): ModelErrorKind {
  const failure = classifyFailure(words).kind;
  // Groq's word for a call that its model wrote wrongly: another try often has it right.
  if (/tool_use_failed/.test(words)) return "other";
  // Larger than what the account may send in a minute: neither a shorter wait nor the context's end.
  if (status === 413 && /tokens per minute|\bTPM\b/i.test(words)) return "bad_request";
  if (status === 413 || (status !== 429 && failure !== "rate" && (tooLong(words) || OVERFLOW.test(words)))) return "overflow";
  if (status === 402 || failure === "credit" || failure === "quota") return "quota";
  // New API's words for a model none of its channels has, which come as a 503.
  if (/model_not_found|not_found_error|no available channel|无可用渠道/i.test(words)) return "bad_request";
  if (status === 429) return "rate";
  if (status === 401 || status === 403) return "auth";
  if (status === 529 || status === 500 || status === 503) return "overloaded";
  if (status === 408 || status === 409 || status === 425 || (status !== undefined && status > 500)) return "network";
  if (status !== undefined && status >= 400) return "bad_request";
  // An error inside a stream that began with a 200: only its words are left.
  if (/overloaded|server_busy|servers? (?:is|are) (?:\w+ )?busy|繁忙|负载/i.test(words)) return "overloaded";
  if (failure === "rate" || failure === "auth") return failure;
  if (/invalid_request/i.test(words)) return "bad_request";
  if (failure === "transport" || /api_error|server_error|internal|timeout|timed out/i.test(words)) return "overloaded";
  return "other";
}

function retryAfter(headers: Headers): number | undefined {
  const raw = headers.get("retry-after-ms") ?? headers.get("retry-after");
  if (!raw?.trim()) return undefined;
  const n = Number(raw);
  if (Number.isFinite(n)) return Math.max(0, headers.has("retry-after-ms") ? n : n * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** The request never got an answer: the network's own error. */
function unreachable(e: unknown, token: string): Refusal {
  const words = e instanceof Error ? e.message || e.name : String(e);
  return new Refusal("network", `the model service cannot be reached: ${withoutSecrets(words, token).slice(0, 300)}`);
}

// ---------------------------------------------------------------- sizes

type Env = Record<string, string | undefined>;

/** `200000`, `200k`, `1m`; undefined for anything else. */
function tokenCount(raw: string | undefined): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([km]?)\s*$/i.exec(raw ?? "");
  const unit = m?.[2]?.toLowerCase();
  const n = m ? Math.round(Number(m[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1000 : 1)) : 0;
  return n > 0 ? n : undefined;
}

/** First match wins. DeepSeek and Claude by their own pages (read 2026-12-30); too small only compacts early, so the others are careful. */
const SIZES: [RegExp, { window: number; output: number }][] = [
  [/^deepseek-(flash|pro|v[4-9])/, { window: 1_000_000, output: 64_000 }],
  [/^claude-3/, { window: 200_000, output: 8_192 }],
  [/^claude-opus-4(-[01])?(-\d{8})?$/, { window: 200_000, output: 32_000 }],
  [/^claude-(opus|sonnet|haiku)-4(-5)?(-\d{8})?$/, { window: 200_000, output: 64_000 }],
  [/^(claude|opus|sonnet|haiku|fable)/, { window: 1_000_000, output: 64_000 }],
  [/^gemini/, { window: 1_000_000, output: 64_000 }],
  [/^gpt-[56]|^codex/, { window: 270_000, output: 64_000 }],
  [/^gpt-4\.1/, { window: 1_000_000, output: 32_000 }],
  [/^(gpt-4|chatgpt)/, { window: 128_000, output: 16_000 }],
  [/^o\d/, { window: 200_000, output: 64_000 }],
  [/^kimi|^qwen3/, { window: 256_000, output: 32_000 }],
  [/^glm-[4-9]|^minimax/, { window: 200_000, output: 32_000 }],
];
const UNKNOWN = { window: 128_000, output: 32_000 };
const sizes = (model: string) => SIZES.find(([name]) => name.test(plainName(model).toLowerCase()))?.[1] ?? UNKNOWN;

/** Windows that refusals named, smaller than what was believed: a gateway may serve a model with less than its vendor does. */
const named = new Map<string, number>();

/** Takes the window from a refusal's words ("48211 tokens > 40000 maximum", "maximum context length is 131072 tokens"); a figure that cannot be meant is left. */
function learnWindow(request: ModelRequest, said: string): void {
  const figure = /tokens?\s*>\s*([\d,]+)/i.exec(said) ?? /\d\s*\+\s*\d+\s*>\s*([\d,]+)/.exec(said) ?? /(?:context (?:length|window|size)|prompt length|token limit)(?: is| of|:)?\s*\(?([\d,]+)/i.exec(said) ?? /input length should be \[\s*\d+\s*,\s*(\d+)/i.exec(said);
  const window = Number(figure?.[1]?.replaceAll(",", ""));
  if (window >= 8_000 && window < contextWindow(request.model) && estimateTokens(request.messages, request.system, request.tools) + request.maxTokens > window * 0.5) named.set(request.model, window);
}

/** How many tokens a request to the model may hold, its answer included. */
export function contextWindow(model: string, env: Env = {}): number {
  const believed = tokenCount(env.SPACE_HARNESS_CONTEXT) ?? (/\[1m\]$/i.test(model) ? 1_000_000 : sizes(model).window);
  return Math.min(believed, named.get(model) ?? believed);
}

/** How long one answer may be, thinking included. */
export function maxOutput(model: string, env: Env = {}): number {
  return tokenCount(env.SPACE_HARNESS_MAX_OUTPUT) ?? Math.min(sizes(model).output, Math.max(1024, Math.floor(contextWindow(model, env) / 4)));
}

/** Rather too many than too few: English and code at 3.3 characters a token, Chinese, Japanese and Korean at 0.8 tokens a character. */
function textTokens(s: string): number {
  let wide = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x2e7f) wide++;
  return Math.ceil((s.length - wide) / 3.3 + wide * 0.8);
}

const IMAGE_TOKENS = 1_600;

function blockTokens(block: Block): number {
  switch (block.type) {
    case "text":
      return textTokens(block.text) + 4;
    case "image":
      return IMAGE_TOKENS;
    case "thinking":
      return textTokens(block.thinking) + 4;
    case "redacted_thinking":
      return textTokens(block.data);
    case "tool_use":
      return textTokens(block.name) + textTokens(JSON.stringify(block.input) ?? "") + 16;
    case "tool_result":
      return 16 + (typeof block.content === "string" ? textTokens(block.content) : block.content.reduce((n, b) => n + blockTokens(b), 0));
  }
}

/** A guess at a request's size, for what no vendor has counted yet. */
export function estimateTokens(messages: Message[], system: string[] = [], tools: ToolSpec[] = []): number {
  let n = messages.length * 4;
  for (const message of messages) for (const block of message.content) n += blockTokens(block);
  for (const s of system) n += textTokens(s);
  for (const tool of tools) n += textTokens(tool.name) + textTokens(tool.description) + textTokens(JSON.stringify(tool.input_schema)) + 16;
  return n;
}
