/**
 * OpenAI's Chat Completions (`POST {base}/v1/chat/completions`), which nearly every vendor copies, each with its own
 * ways: where the thinking stands, how a call's pieces are numbered, when the token counts come and how an answer ends.
 *
 * What vendors do differently was learnt from Magpie (github.com/yetone/magpie, MIT), a gateway that translates
 * between the same APIs, and from the vendors' pages (read 2027-01-01).
 */
import { type Fields, fieldsOrNull, isFields } from "../decode.ts";
import type { ModelAnswer } from "./types.ts";
import { byOpenai } from "../gateway/kinds.ts";
import { AnswerEvents, cacheKey, effortFor, limitName, parameters, pictureUrl, type Seal, textOf, type Wire, type WireReader, type WireRequest } from "./wire.ts";

export const chatWire: Wire = { path: "/v1/chat/completions", body, reader };

// ---------------------------------------------------------------- the request

function body(request: WireRequest): Fields {
  const { model, maxTokens, system, messages, tools, taught } = request;
  const has = (name: string) => !taught.without.has(name);
  const effort = taught.plain || !has("reasoning") ? undefined : effortFor(request);
  return {
    model: model.replace(/\[1m\]$/i, ""),
    messages: [
      ...(system.length ? [{ role: "system", content: system.join("\n\n") }] : []),
      ...messages.flatMap((m) => (m.role === "assistant" ? [said(m.content, request)] : given(m.content))),
    ],
    ...(tools.length ? { tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: parameters(t) } })) } : {}),
    [limitName(model, taught)]: maxTokens,
    ...(taught.missing === "off" ? { thinking: { type: "disabled" } } : effort ? { reasoning_effort: effort } : {}),
    ...(byOpenai(model) && has("prompt_cache_key") ? { prompt_cache_key: cacheKey(request) } : {}),
    stream: true,
    ...(has("stream_options") ? { stream_options: { include_usage: true } } : {}),
  };
}

/** What Gemini takes in place of a signature it never gave, for the calls of another model. */
const UNSIGNED = { google: { thought_signature: "skip_thought_signature_validator" } };

function said(content: Fields[], { taught }: WireRequest): Fields {
  const text = content.map(textOf).filter(Boolean).join("\n\n");
  const seals = content.flatMap((b) => (b.type === "sealed" ? [b.seal as Seal] : []));
  const extras = Object.assign({}, ...seals.map((s) => s.calls)) as Fields;
  const calls = content.filter((b) => b.type === "tool_use").map((b, i) => {
    const extra = extras[i] ?? (taught.unsigned && i === 0 ? UNSIGNED : undefined);
    return { id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input) }, ...(extra ? { extra_content: extra } : {}) };
  });
  // Thinking goes back in the field it came in, to those that gave it: DeepSeek and Kimi refuse a call without it.
  const thought: Record<string, string> = {};
  for (const b of content) {
    const field = b.type === "sealed" ? (b.seal as Seal).field : "";
    if (field && !taught.without.has(field)) thought[field] = (thought[field] ?? "") + String(b.thinking);
  }
  // One that has none to give, another model's answer, says so with a space: an empty one counts as missing.
  if (taught.missing === "filled" && !Object.keys(thought).length) thought.reasoning_content = " ";
  return { role: "assistant", content: text || (calls.length ? null : "(no answer)"), ...thought, ...(calls.length ? { tool_calls: calls } : {}) };
}

/** The results of the calls before it, each a message of its own and all of them first, then what the person says. */
function given(content: Fields[]): Fields[] {
  const results: Fields[] = [];
  const parts: Fields[] = [];
  const picture = (url: string) => parts.push({ type: "image_url", image_url: { url } });
  for (const b of content.filter((c) => c.type === "tool_result")) {
    const inner = Array.isArray(b.content) ? b.content.filter(isFields) : [{ type: "text", text: String(b.content) }];
    const urls = inner.flatMap((c) => pictureUrl(c) ?? []);
    const text = inner.map(textOf).filter(Boolean).join("\n\n");
    // A result is text here. Its pictures come right after the results, in a message that says whose they are.
    if (urls.length) parts.push({ type: "text", text: `[${urls.length === 1 ? "the picture" : `the ${urls.length} pictures`} of the result of call ${String(b.tool_use_id)}]` });
    urls.forEach(picture);
    results.push({ role: "tool", tool_call_id: b.tool_use_id, content: [text, urls.length ? "[its pictures are in the next message]" : ""].filter(Boolean).join("\n\n") || "(no output)" });
  }
  for (const b of content) {
    const url = pictureUrl(b);
    if (url) picture(url);
    else if (b.type === "text") parts.push({ type: "text", text: textOf(b) });
  }
  if (!parts.length) return results;
  // Some vendors take a list only where there are pictures.
  return [...results, { role: "user", content: parts.some((p) => p.type !== "text") ? parts : parts.map(textOf).join("\n\n") }];
}

// ---------------------------------------------------------------- the answer

function isWhole(json: string): boolean {
  try {
    JSON.parse(json);
    return true;
  } catch {
    return false;
  }
}
/** Thinking that a model writes into its text, before the answer. */
const OPENS = ["<think>", "<thinking>", "<thought>"];
const FIELDS = ["reasoning_content", "reasoning", "reasoning_text"];
const STOPS: Record<string, ModelAnswer["stopReason"]> = { length: "max_tokens", max_tokens: "max_tokens", content_filter: "refusal", sensitive: "refusal", tool_calls: "tool_use", function_call: "tool_use", stop: "end_turn" };

type Call = { id: string; name: string; /** Its arguments until now. */ input: string; index: number | null; extra: unknown };

function reader(model: string): WireReader {
  const out = new AnswerEvents();
  const calls: Call[] = [];
  /** The call that a vendor's own number stands for now. */
  const numbered = new Map<number, Call>();
  let text: number | null = null;
  let thinking: number | null = null;
  const thoughts: { index: number; field: string }[] = [];
  /** The beginning of the text, while it may still be an opening tag. */
  let head: string | null = "";
  /** The tag that closes the thinking in the text, and the end of it that may be the beginning of that tag. */
  let closing: string | null = null;
  let tail = "";
  let finish: string | null = null;
  let usage: unknown;
  /** Something of the answer came in a piece. */
  let came = false;

  const closeText = () => {
    if (text !== null) out.close(text);
    text = null;
  };
  const think = (s: string, from: string) => {
    if (!s) return;
    closeText();
    if (thinking === null) thoughts.push({ index: (thinking = out.open({ type: "thinking", thinking: "" })), field: from });
    out.thinking(thinking, s);
  };
  const closeThinking = () => {
    if (thinking !== null) out.close(thinking);
    thinking = null;
  };
  const speak = (s: string) => {
    if (!s) return;
    closeThinking();
    text ??= out.open({ type: "text", text: "" });
    out.text(text, s);
  };
  const inside = (s: string) => {
    tail += s;
    const end = tail.indexOf(closing!);
    if (end >= 0) {
      const after = tail.slice(end + closing!.length).trimStart();
      think(tail.slice(0, end), "");
      closing = null;
      tail = "";
      speak(after);
      return;
    }
    let keep = Math.min(tail.length, closing!.length - 1);
    while (keep > 0 && !closing!.startsWith(tail.slice(-keep))) keep--;
    think(tail.slice(0, tail.length - keep), "");
    tail = keep ? tail.slice(-keep) : "";
  };
  const content = (s: string) => {
    if (closing !== null) return inside(s);
    if (head === null) return speak(s);
    head += s;
    const begun = head.trimStart();
    const tag = OPENS.find((o) => begun.startsWith(o));
    if (tag) {
      head = null;
      closing = tag.replace("<", "</");
      return inside(begun.slice(tag.length));
    }
    if (OPENS.some((o) => o.startsWith(begun))) return;
    const all = head;
    head = null;
    speak(all);
  };
  /** What was held back turned out to be all there is. */
  const settle = () => {
    if (closing !== null) think(tail, "");
    else if (head) speak(head);
    head = closing = null;
    tail = "";
  };

  const call = (raw: Fields) => {
    const fn = fieldsOrNull(raw.function) ?? {};
    const name = typeof fn.name === "string" ? fn.name : "";
    const id = typeof raw.id === "string" ? raw.id : "";
    const n = typeof raw.index === "number" ? raw.index : undefined;
    let open = n === undefined ? (id ? calls.find((c) => c.id === id) : name ? undefined : calls.at(-1)) : numbered.get(n);
    // Some give every call the same number: another id together with a name begins the next one.
    if (open && id && name && open.id && id !== open.id) open = undefined;
    // Without ids: another name, or the same one again with an input after a whole one.
    if (open?.name && name && !(id && open.id) && (name !== open.name || (fn.arguments && isWhole(open.input)))) open = undefined;
    if (!open) {
      calls.push((open = { id, name: "", input: "", index: null, extra: undefined }));
      if (n !== undefined) numbered.set(n, open);
    }
    open.id ||= id;
    open.extra ??= raw.extra_content;
    open.name ||= name;
    const input = typeof fn.arguments === "string" ? fn.arguments : isFields(fn.arguments) ? JSON.stringify(fn.arguments) : "";
    open.input += input;
    if (open.index === null) {
      if (!open.name) return;
      settle();
      closeText();
      closeThinking();
      open.index = out.open({ type: "tool_use", id: open.id, name: open.name, input: {} });
      out.input(open.index, open.input);
    } else out.input(open.index, input);
  };

  const delta = (d: Fields) => {
    const from = FIELDS.find((f) => typeof d[f] === "string" && d[f]);
    if (from) think(String(d[from]), from);
    if (typeof d.content === "string") content(d.content);
    else if (Array.isArray(d.content)) {
      // Mistral's parts: text, and thinking that is a list of texts itself.
      for (const p of d.content.filter(isFields)) {
        if (Array.isArray(p.thinking)) think(p.thinking.filter(isFields).map((t) => String(t.text ?? "")).join(""), "");
        else if (typeof p.text === "string") content(p.text);
      }
    }
    if (typeof d.refusal === "string" && d.refusal) {
      speak(d.refusal);
      finish ??= "content_filter";
    }
    if (Array.isArray(d.tool_calls)) for (const c of d.tool_calls.filter(isFields)) call(c);
  };

  const end = () => {
    if (out.ended) return;
    settle();
    closeText();
    closeThinking();
    // One that never got a name is told to the model as what it is.
    for (const c of calls) out.close((c.index ??= out.open({ type: "tool_use", id: c.id, name: c.name, input: {} })));
    const extras = Object.fromEntries(calls.flatMap((c, i) => (c.extra === undefined || c.extra === null ? [] : [[i, c.extra]])));
    const signed = Object.keys(extras).length ? { calls: extras } : {};
    thoughts.forEach(({ index, field }, i) => out.seal(index, { api: "chat", model, field, ...(i ? {} : signed) }));
    if (!thoughts.length && signed.calls) out.seal(-0.5, { api: "chat", model, ...signed });
    out.end(STOPS[finish ?? "stop"] ?? "other", usage);
  };

  const read = (chunk: Fields) => {
    out.start(chunk.id, chunk.model);
    const choices = Array.isArray(chunk.choices) ? chunk.choices.filter(isFields) : [];
    const choice = choices.find((c) => !c.index);
    // Kimi counts inside the choice.
    usage = chunk.usage ?? choice?.usage ?? usage;
    if (!choice) return;
    const d = fieldsOrNull(choice.delta);
    if (d) delta(d);
    // The whole answer instead of a piece: all there is, or, after the pieces, the same once more.
    else if (!came) delta(fieldsOrNull(choice.message) ?? {});
    came ||= Object.entries(d ?? {}).some(([k, v]) => k !== "role" && v);
    if (typeof choice.finish_reason !== "string" || !choice.finish_reason) return;
    finish = finish === "content_filter" ? finish : choice.finish_reason;
    if (/error/.test(finish)) out.error(choice.error ?? chunk.error, `the answer ended with ${finish}`);
  };

  return {
    read(chunk) {
      read(chunk);
      return out.take();
    },
    // The counts come after the reason it ended for, so the end is where the stream is. `[DONE]` is one without a reason too.
    end(said) {
      if (said || finish !== null) end();
      return out.take();
    },
    whole(answer) {
      if (!Array.isArray(answer.choices) || !answer.choices.length) return null;
      read(answer);
      end();
      return out.take();
    },
  };
}
