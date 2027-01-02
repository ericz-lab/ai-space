/**
 * What the three APIs of a model have in common (docs/harness.md#the-model). The harness keeps a conversation in the
 * shape of Anthropic Messages whatever answers it. `model.ts` cleans a request and reads an answer in that shape; for a
 * model that speaks one of OpenAI's APIs, a `Wire` writes the cleaned request in that API's shape and turns the events
 * of its answer into Anthropic's, so that nothing after it knows the difference.
 */
import { type Decoder, type Fields, fieldsOrNull, isFields, lenient, object, oneOf, optional, string } from "../decode.ts";
import { readUsage } from "../gateway/forward.ts";
import { TEXT_APIS, type TextApi } from "../gateway/types.ts";
import type { Effort, ModelAnswer, TokenUsage, ToolSpec } from "./types.ts";

export type WireMessage = { role: "user" | "assistant"; content: Fields[] };
/** One request, cleaned (`model.ts`). A block `{ type: "sealed", seal }` stands where a thinking block was that holds what this model gave to be sent back, with the block's `thinking`. */
export type WireRequest = { model: string; maxTokens: number; system: string[]; messages: WireMessage[]; tools: ToolSpec[]; effort?: Effort | undefined; taught: Taught };

/** Reads one answer: Anthropic's stream events for what came, and those that were still open at its end. */
export type WireReader = {
  read(event: Fields): Fields[];
  /** The stream is over. `said`: with the API's own word for it. An answer that had no end gives nothing. */
  end(said: boolean): Fields[];
  /** An answer that came as one JSON. Null when it is none. */
  whole(answer: Fields): Fields[] | null;
};
export type Wire = { path: string; body(request: WireRequest): Fields; reader(model: string): WireReader };

/** What a model's refusals taught about its OpenAI API. */
export type Taught = {
  /** Parameters it does not know, by the names in `OPTIONAL`. */
  without: Set<string>;
  /** The efforts it has. */
  efforts?: string[];
  /** Its name for the longest answer, in Chat Completions. */
  limit?: "max_tokens" | "max_completion_tokens";
  /** It refuses `reasoning` and `reasoning_effort` altogether. */
  plain?: boolean | undefined;
  /** It wants the thinking of every earlier answer back (`Learnt` in `model.ts`). */
  missing?: "filled" | "off" | undefined;
  /** A Gemini that wants the signature of calls another model made: it is told to go on without. */
  unsigned?: boolean;
};

export const plainName = (model: string): string => model.replace(/\[1m\]$/i, "").replace(/^.*\//, "");
/** OpenAI's own models, wherever they are served; the open ones (`gpt-oss`) are like any other vendor's. */
export const byOpenai = (model: string): boolean => /^(gpt-\d|chatgpt|o\d|codex)/i.test(plainName(model));

/** Which API each model is asked through, from `SPACE_HARNESS_API`: one word for all, or JSON with the models that do not speak Messages. */
export function apisOf(raw: string | undefined): (model: string) => TextApi {
  const said = raw?.trim();
  if (!said) return () => "messages";
  const word = TEXT_APIS.find((api) => api === said);
  if (word) return () => word;
  let map: Fields | null = null;
  try {
    map = fieldsOrNull(JSON.parse(said));
  } catch {}
  if (!map) throw new Error(`SPACE_HARNESS_API must be ${TEXT_APIS.join(", ")}, or a JSON object from a model to one of them`);
  const apis = new Map(Object.entries(map).flatMap(([model, v]) => TEXT_APIS.filter((api) => api === v).map((api) => [model, api] as const)));
  return (model) => apis.get(model) ?? "messages";
}

// ---------------------------------------------------------------- what is kept for the vendor

/**
 * What an answer holds that only the model that gave it can use, and wants back with the next request: OpenAI's sealed
 * reasoning and the phase of a message, the field a vendor's thinking came in, the signature Gemini puts on a call.
 * It is kept as the signature of a thinking block, the one place the Messages shape has for such a thing.
 */
export type Seal = {
  api: "chat" | "responses";
  /** The model as it was asked for: no other one gets it. */
  model: string;
  /** Responses: the reasoning as it came, to stand where the block stands. */
  item?: Fields | undefined;
  /** Responses: the phase of the text that follows. */
  phase?: string | undefined;
  /** Chat Completions: the field the thinking came in; "" when it stood in the text, which goes back without it. */
  field?: string | undefined;
  /** Chat Completions: `extra_content` of the answer's calls, by their place among them. */
  calls?: Fields | undefined;
};

const SEAL = "space-openai:";
const fields: Decoder<Fields> = (raw, path) => {
  if (!isFields(raw)) throw new Error(`${path} must be an object`);
  return raw;
};
const seal: Decoder<Seal> = object({ api: oneOf(["chat", "responses"]), model: string, item: lenient(optional(fields)), phase: lenient(optional(string)), field: lenient(optional(string)), calls: lenient(optional(fields)) });

/** The seal in a thinking block's signature; null for a vendor's own signature. */
export function sealIn(signature: string | undefined): Seal | null {
  if (!signature?.startsWith(SEAL)) return null;
  try {
    return seal(JSON.parse(signature.slice(SEAL.length)), "seal");
  } catch {
    return null;
  }
}

export const isSealed = (signature: string | undefined): boolean => !!signature?.startsWith(SEAL);

// ---------------------------------------------------------------- the answer

/** Writes an answer as Anthropic's stream events. A `sealed` event is for the message alone: nobody watches it. */
export class AnswerEvents {
  private events: Fields[] = [];
  private blocks = 0;
  private started = false;
  ended = false;

  start(id: unknown, model: unknown): void {
    if (this.started) return;
    this.started = true;
    this.events.push({ type: "message_start", message: { ...(typeof id === "string" ? { id } : {}), ...(typeof model === "string" ? { model } : {}), role: "assistant", content: [] } });
  }
  open(block: Fields): number {
    this.events.push({ type: "content_block_start", index: this.blocks, content_block: block });
    return this.blocks++;
  }
  text(index: number, text: string): void {
    if (text) this.events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
  }
  thinking(index: number, thinking: string): void {
    if (thinking) this.events.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } });
  }
  input(index: number, partial_json: string): void {
    if (partial_json) this.events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } });
  }
  close(index: number): void {
    this.events.push({ type: "content_block_stop", index });
  }
  /** On the thinking block `index`; half a step before another block, it becomes a block of its own in front of that one. */
  seal(index: number, what: Seal): void {
    this.events.push({ type: "sealed", index, signature: SEAL + JSON.stringify(what) });
  }
  error(raw: unknown, otherwise: string): void {
    const said = fieldsOrNull(raw);
    this.ended = true;
    this.events.push({ type: "error", error: { ...said, message: typeof said?.message === "string" && said.message ? said.message : typeof raw === "string" && raw ? raw : otherwise } });
  }
  end(stop: ModelAnswer["stopReason"], usage: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.events.push({ type: "message_delta", delta: { stop_reason: stop }, usage: tokens(usage) }, { type: "message_stop" });
  }
  take(): Fields[] {
    return this.events.splice(0);
  }
}

/** OpenAI counts what it read from and wrote to its cache within the input, Anthropic beside it. */
function tokens(raw: unknown): TokenUsage | undefined {
  const u = readUsage(raw);
  return u && { input_tokens: u.inputTokens, output_tokens: u.outputTokens, cache_read_input_tokens: u.cacheReadTokens, cache_creation_input_tokens: u.cacheWriteTokens };
}

// ---------------------------------------------------------------- the request

/** A picture as a data URL; null for another block. */
export function pictureUrl(block: Fields): string | null {
  const source = block.type === "image" ? fieldsOrNull(block.source) : null;
  return source ? `data:${String(source.media_type)};base64,${String(source.data)}` : null;
}

export const textOf = (block: Fields): string => (block.type === "text" ? String(block.text) : "");

/** OpenAI wants `properties` also where a tool takes nothing. */
export const parameters = (tool: ToolSpec): Fields => ({ ...tool.input_schema, type: "object", properties: tool.input_schema.properties ?? {} });

/** Requests with the same key are sent to the machine that has their beginning in its cache: one key for a conversation, which is known by how it begins. */
export function cacheKey({ system, messages }: WireRequest): string {
  const first = messages[0]?.content.map(textOf).join("\n") ?? "";
  return new Bun.CryptoHasher("sha256").update(JSON.stringify([system[0] ?? "", first])).digest("hex").slice(0, 32);
}

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/** The effort asked for, or the next lower one that this model has. */
export function effortFor({ effort, taught }: Pick<WireRequest, "effort" | "taught">): string | undefined {
  if (!effort || !taught.efforts || taught.efforts.includes(effort)) return effort;
  const has = EFFORTS.filter((e) => taught.efforts!.includes(e));
  return has.findLast((e) => EFFORTS.indexOf(e) < EFFORTS.indexOf(effort)) ?? has[0];
}

// ---------------------------------------------------------------- refusals

/** What a request can do without, as refusals name it. The narrower name comes first: `reasoning.summary` is about the summary. */
const OPTIONAL = ["prompt_cache_key", "stream_options", "summary", "include", "store", "reasoning_content", "reasoning_text", "reasoning"];
const NOT_TAKEN = /unsupported|unknown|unrecogni[sz]ed|unexpected|not (?:currently |yet )?(?:supported|permitted|allowed|recogni[sz]ed)|(?:does|do)(?: not|n't) (?:support|recogni[sz]e)|extra (?:inputs|fields)|must be verified|不支持/i;

/**
 * Takes from a refusal what one of OpenAI's APIs will not have; false when it says nothing of that kind. `sealed`: whether
 * the request carried a seal, `drop` leaves all of them out from now on.
 */
export function learnApi(said: string, api: Seal["api"], request: Pick<WireRequest, "model" | "effort">, taught: Taught, sealed: boolean, drop: () => void): boolean {
  // "Unsupported value: 'max' is not supported with the 'gpt-5.1' model. Supported values are: 'low', 'medium', and 'high'."
  const values = /supported values (?:are|include)\b(.*)/i.exec(said)?.[1]?.toLowerCase().match(/[a-z]+/g)?.filter((w) => EFFORTS.includes(w));
  if (values?.length && request.effort && !taught.efforts) {
    taught.efforts = values;
    return true;
  }
  const refused = NOT_TAKEN.test(said);
  // "'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."
  const limit = /\bmax_(?:completion_)?tokens\b/.exec(said)?.[0];
  if (api === "chat" && limit && refused && limit === limitName(request.model, taught) && !taught.limit) {
    taught.limit = limit === "max_tokens" ? "max_completion_tokens" : "max_tokens";
    return true;
  }
  if (/encrypted content is not supported/i.test(said) && !taught.without.has("include")) {
    taught.without.add("include");
    drop();
    return true;
  }
  if (sealed && /encrypted|without its required|\brs_\w+|signature/i.test(said) && !/missing/i.test(said)) {
    drop();
    return true;
  }
  if (api === "chat" && /thought_signature/i.test(said) && !taught.unsigned) return (taught.unsigned = true);
  const name = refused ? OPTIONAL.find((o) => new RegExp(`\\b${o === "summary" ? "summar(?:y|ies)" : o}\\b`, "i").test(said) && !taught.without.has(o)) : undefined;
  if (name) taught.without.add(name);
  return !!name;
}

export const limitName = (model: string, taught: Taught): "max_tokens" | "max_completion_tokens" => taught.limit ?? (byOpenai(model) ? "max_completion_tokens" : "max_tokens");
