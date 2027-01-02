/**
 * OpenAI's Responses API (`POST {base}/v1/responses`), the one its reasoning models are made for: what they thought comes
 * sealed, and goes back with the next request, as nothing is stored at OpenAI (`store: false`).
 *
 * The shapes are those of OpenAI's own SDK (openai-node, read 2027-01-01); what its models need beyond them was learnt
 * from Magpie (github.com/yetone/magpie, MIT), a gateway that translates between the same APIs.
 */
import { type Fields, fieldsOrNull, isFields } from "../decode.ts";
import type { ModelAnswer } from "./types.ts";
import { byOpenai } from "../gateway/kinds.ts";
import { AnswerEvents, cacheKey, effortFor, parameters, pictureUrl, plainName, type Seal, textOf, type Wire, type WireReader, type WireRequest } from "./wire.ts";

export const responsesWire: Wire = { path: "/v1/responses", body, reader };

// ---------------------------------------------------------------- the request

/** The models that reason without being told an effort, and that take `reasoning` at all. */
const reasons = (model: string): boolean => /^(gpt-([5-9]|\d\d)|o\d|codex)/i.test(plainName(model)) && !/-chat\b/i.test(model);

function body(request: WireRequest): Fields {
  const { model, maxTokens, system, messages, tools, taught } = request;
  const input = messages.flatMap((m) => (m.role === "assistant" ? said(m.content, taught.without.has("include")) : given(m.content)));
  // GPT-6.2 and later read `instructions` after the input, where they end what the cache can keep. First in the input,
  // where Codex has them too, they are in front of it on every model.
  const own = byOpenai(model);
  if (own && system.length) input.unshift({ type: "message", role: "developer", content: system.map((text) => ({ type: "input_text", text })) });
  const effort = effortFor(request);
  const thinks = !taught.plain && !taught.without.has("reasoning") && (effort !== undefined || reasons(model));
  const has = (name: string) => !taught.without.has(name);
  return {
    model: model.replace(/\[1m\]$/i, ""),
    ...(!own && system.length ? { instructions: system.join("\n\n") } : {}),
    input,
    // Without the word, a schema is strict here: every property required, no others allowed.
    ...(tools.length ? { tools: tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: parameters(t), strict: false })) } : {}),
    max_output_tokens: maxTokens,
    ...(thinks ? { reasoning: { ...(effort ? { effort } : {}), ...(has("summary") ? { summary: "auto" } : {}) } } : {}),
    ...(thinks && has("include") ? { include: ["reasoning.encrypted_content"] } : {}),
    ...(has("prompt_cache_key") ? { prompt_cache_key: cacheKey(request) } : {}),
    ...(has("store") ? { store: false } : {}),
    stream: true,
  };
}

/** One answer of the model: its reasoning, messages and calls, in their order. */
function said(content: Fields[], unsealed: boolean): Fields[] {
  const out: Fields[] = [];
  let phase: string | undefined;
  for (const b of content) {
    if (b.type === "text") {
      out.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: textOf(b) }], ...(phase ? { phase } : {}) });
      phase = undefined;
    } else if (b.type === "tool_use") out.push({ type: "function_call", call_id: b.id, name: b.name, arguments: JSON.stringify(b.input) });
    else if (b.type === "sealed") {
      const seal = b.seal as Seal;
      if (seal.item && !unsealed) out.push(seal.item);
      phase = seal.phase;
    }
  }
  // Reasoning that nothing came of is refused: "provided without its required following item".
  while (out.at(-1)?.type === "reasoning") out.pop();
  return out.length ? out : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "(no answer)" }] }];
}

/** One message of the person's, which also brings the results of the calls before it. */
function given(content: Fields[]): Fields[] {
  const out: Fields[] = [];
  let parts: Fields[] | null = null;
  const part = (b: Fields): Fields => {
    const url = pictureUrl(b);
    return url ? { type: "input_image", image_url: url, detail: "auto" } : { type: "input_text", text: textOf(b) };
  };
  for (const b of content) {
    if (b.type === "tool_result") {
      parts = null;
      out.push({ type: "function_call_output", call_id: b.tool_use_id, output: Array.isArray(b.content) ? b.content.map(part) : b.content });
    } else {
      if (!parts) out.push({ type: "message", role: "user", content: (parts = []) });
      parts.push(part(b));
    }
  }
  return out;
}

// ---------------------------------------------------------------- the answer

type Open = { type: string; /** Its block, once it has one. */ index: number | null; /** What came of it in pieces. */ got: boolean; part: number; done: boolean };

function reader(model: string): WireReader {
  const out = new AnswerEvents();
  const items = new Map<number, Open>();
  let refused = false;
  /** The last reasoning until text follows it: the text's phase is kept with it. */
  let last: { index: number; seal: Seal } | null = null;
  const sealed: { index: number; seal: Seal }[] = [];

  const at = (event: Fields, type: string, fresh = false): Open => {
    const n = typeof event.output_index === "number" ? event.output_index : Math.max(0, items.size - (fresh ? 0 : 1));
    let open = items.get(n);
    if (!open) items.set(n, (open = { type, index: null, got: false, part: 0, done: false }));
    return open;
  };
  const block = (open: Open, start: Fields): number => (open.index ??= out.open(start));
  const thought = (open: Open, text: unknown, part: unknown) => {
    if (typeof text !== "string" || !text) return;
    const index = block(open, { type: "thinking", thinking: "" });
    const n = typeof part === "number" ? part : open.part;
    if (open.got && n !== open.part) out.thinking(index, "\n\n");
    open.part = n;
    open.got = true;
    out.thinking(index, text);
  };
  const spoken = (open: Open, text: unknown) => {
    if (typeof text !== "string" || !text) return;
    open.got = true;
    out.text(block(open, { type: "text", text: "" }), text);
  };

  const begin = (event: Fields, item: Fields) => {
    const open = at(event, String(item.type), true);
    if (item.type === "function_call") block(open, { type: "tool_use", id: item.call_id, name: item.name, input: {} });
  };
  const finish = (event: Fields, item: Fields) => {
    const open = at(event, String(item.type));
    if (open.done) return;
    open.done = true;
    const parts = (list: unknown) => (Array.isArray(list) ? list.filter(isFields) : []);
    if (item.type === "message") {
      if (!open.got) for (const p of parts(item.content)) spoken(open, p.text ?? p.refusal);
      if (typeof item.phase === "string" && open.index !== null) {
        if (last) last.seal.phase = item.phase;
        // Before the text it is about, though it is only known after it.
        else sealed.push({ index: open.index - 0.5, seal: { api: "responses", model, phase: item.phase } });
      }
      last = null;
    } else if (item.type === "function_call") {
      const index = block(open, { type: "tool_use", id: item.call_id, name: item.name, input: {} });
      if (!open.got && typeof item.arguments === "string") out.input(index, item.arguments);
    } else if (item.type === "reasoning") {
      if (!open.got) {
        parts(item.summary).forEach((p, i) => thought(open, p.text, i));
        if (!open.got) parts(item.content).forEach((p, i) => thought(open, p.text, i));
      }
      if (typeof item.encrypted_content === "string" && item.encrypted_content) {
        const index = block(open, { type: "thinking", thinking: "" });
        const { type, id, summary, encrypted_content } = item;
        last = { index, seal: { api: "responses", model, item: { type, ...(typeof id === "string" ? { id } : {}), summary: Array.isArray(summary) ? summary : [], encrypted_content } } };
        sealed.push(last);
      }
    }
    if (open.index !== null) out.close(open.index);
  };
  const over = (response: Fields, status: unknown) => {
    out.start(response.id, response.model);
    if (status === "failed" || status === "cancelled") return out.error(response.error, `the answer was ${String(status)}`);
    // All of it once more, and not always at the same places: only for a vendor whose stream did not end its items.
    if (Array.isArray(response.output) && ![...items.values()].some((i) => i.done)) response.output.forEach((item, output_index) => {
      const f = fieldsOrNull(item);
      if (f) finish({ output_index }, f);
    });
    for (const [, open] of items) if (!open.done && open.index !== null) out.close(open.index);
    for (const s of sealed.splice(0)) out.seal(s.index, s.seal);
    const why = fieldsOrNull(response.incomplete_details)?.reason;
    const called = [...items.values()].some((i) => i.type === "function_call");
    const stop: ModelAnswer["stopReason"] = why === "content_filter" ? "refusal" : status === "incomplete" ? "max_tokens" : refused ? "refusal" : called ? "tool_use" : "end_turn";
    out.end(stop, response.usage);
  };

  return {
    read(event) {
      const response = fieldsOrNull(event.response);
      const item = fieldsOrNull(event.item);
      switch (event.type) {
        case "response.created":
        case "response.in_progress":
          out.start(response?.id, response?.model);
          break;
        case "response.output_item.added":
          if (item) begin(event, item);
          break;
        case "response.output_item.done":
          if (item) finish(event, item);
          break;
        case "response.output_text.delta":
          spoken(at(event, "message"), event.delta);
          break;
        case "response.refusal.delta":
          refused = true;
          spoken(at(event, "message"), event.delta);
          break;
        case "response.reasoning_summary_text.delta":
          thought(at(event, "reasoning"), event.delta, event.summary_index);
          break;
        case "response.reasoning_text.delta":
          thought(at(event, "reasoning"), event.delta, event.content_index);
          break;
        case "response.function_call_arguments.delta": {
          const open = at(event, "function_call");
          if (open.index === null || typeof event.delta !== "string") break;
          open.got = true;
          out.input(open.index, event.delta);
          break;
        }
        case "response.completed":
        case "response.incomplete":
        case "response.failed":
          over(response ?? {}, event.type.slice("response.".length));
          break;
        case "error":
          out.error(fieldsOrNull(event.error) ?? { code: event.code, message: event.message }, "the model service reported an error");
      }
      return out.take();
    },
    // `response.completed` is its end, and nothing else is.
    end: () => out.take(),
    whole(answer) {
      if (!Array.isArray(answer.output)) return null;
      over(answer, answer.status);
      return out.take();
    },
  };
}
