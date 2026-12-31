/**
 * A model for tests: it answers from a script and keeps every request it got. No test of the harness asks a real one.
 *
 *     const model = scriptedModel([
 *       { text: "I look first.", tools: [{ name: "Read", input: { file_path: "/a" } }] },
 *       "The file is empty.",
 *     ]);
 *
 * Steps are used in order. A step with `when` waits for the request it is meant for and goes before the others then:
 * that is how a test tells apart a subagent's requests, a side question or a compaction that run at the same time.
 */
import { type Block, type Message, type ModelAnswer, type ModelClient, ModelError, type ModelRequest, type TokenUsage } from "./types.ts";

export type ScriptedStep = {
  /** Used only for a request it says yes to; `times` when for more than one (`Infinity` for all). */
  when?: (request: ModelRequest) => boolean;
  times?: number;
  thinking?: string;
  text?: string;
  tools?: { name: string; input: unknown; id?: string }[];
  /** The whole answer's blocks, instead of the three above. */
  content?: Block[];
  stopReason?: ModelAnswer["stopReason"];
  usage?: Partial<TokenUsage>;
  /** Thrown instead of an answer, or after the content was streamed when there is some. */
  error?: ModelError;
  /** Before the answer starts. */
  delayMs?: number;
  /** Says nothing more until the request is aborted, after the content was streamed. */
  hang?: boolean;
};
export type Script = string | ScriptedStep | ((request: ModelRequest) => string | ScriptedStep | Promise<string | ScriptedStep>);

export type ScriptedModel = ModelClient & {
  /** Every request, copied as it was when it came. */
  requests: Omit<ModelRequest, "signal">[];
  /** Adds steps to the end. */
  push(...steps: Script[]): void;
  /** Settles when the `n`th request has come (1 is the first). */
  asked(n: number): Promise<Omit<ModelRequest, "signal">>;
  /** Steps not used yet; a finished script leaves 0. */
  left(): number;
};

export function scriptedModel(steps: Script[] = []): ScriptedModel {
  const queue: { step: Script; left: number }[] = [];
  const requests: ScriptedModel["requests"] = [];
  const waiting: { n: number; done: (request: Omit<ModelRequest, "signal">) => void }[] = [];
  const push = (...more: Script[]) => {
    for (const step of more) queue.push({ step, left: typeof step === "object" ? (step.times ?? 1) : 1 });
  };
  push(...steps);

  const next = (request: ModelRequest): Script => {
    const wanted = (step: Script) => (typeof step === "object" && step.when ? step.when(request) : null);
    let at = queue.findIndex((q) => wanted(q.step) === true);
    if (at < 0) at = queue.findIndex((q) => wanted(q.step) === null);
    const found = queue[at];
    if (!found) throw new Error(`the scripted model has no step for request ${requests.length}: ${lastWords(request.messages)}`);
    if (--found.left <= 0) queue.splice(at, 1);
    return found.step;
  };

  return {
    requests,
    push,
    left: () => queue.filter((q) => Number.isFinite(q.left)).length,
    asked: (n) => new Promise((done) => (requests[n - 1] ? done(requests[n - 1]!) : waiting.push({ n, done }))),
    async answer(request, onEvent) {
      const { signal, ...rest } = request;
      if (signal.aborted) throw new ModelError("aborted", "stopped");
      const kept = structuredClone(rest);
      const n = requests.push(kept);
      for (let i = waiting.length - 1; i >= 0; i--) if (waiting[i]!.n === n) waiting.splice(i, 1)[0]!.done(kept);
      const found = next(request);
      const given = typeof found === "function" ? await found(request) : found;
      const step: ScriptedStep = typeof given === "string" ? { text: given } : given;
      await pause(step.delayMs ?? 0, signal);

      const content: Block[] = step.content ?? [
        ...(step.thinking === undefined ? [] : [{ type: "thinking" as const, thinking: step.thinking, signature: "scripted" }]),
        ...(step.text === undefined ? [] : [{ type: "text" as const, text: step.text }]),
        ...(step.tools ?? []).map((t, i) => ({ type: "tool_use" as const, id: t.id ?? `call_${n}_${i}`, name: t.name, input: t.input })),
      ];
      if (step.error && !content.length) throw step.error;
      const stopReason = step.stopReason ?? (content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn");
      const usage: TokenUsage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...step.usage };
      const id = `msg_${n}`;
      stream(id, request.model, content, usage, onEvent);
      if (step.hang) await pause(Number.POSITIVE_INFINITY, signal);
      if (step.error) throw step.error;
      onEvent?.({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { ...usage } });
      onEvent?.({ type: "message_stop" });
      return { id, model: request.model, content: structuredClone(content), stopReason, usage };
    },
  };
}

/** The events a vendor sends for these blocks; text comes in two pieces, so that a reader must join them. */
function stream(id: string, model: string, content: Block[], usage: TokenUsage, onEvent?: (event: Record<string, unknown>) => void): void {
  if (!onEvent) return;
  onEvent({ type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 0 } } });
  const halves = (s: string) => [s.slice(0, s.length >> 1), s.slice(s.length >> 1)].filter(Boolean);
  content.forEach((block, index) => {
    const start = (content_block: unknown) => onEvent({ type: "content_block_start", index, content_block });
    const delta = (d: unknown) => onEvent({ type: "content_block_delta", index, delta: d });
    if (block.type === "text") {
      start({ type: "text", text: "" });
      for (const text of halves(block.text)) delta({ type: "text_delta", text });
    } else if (block.type === "thinking") {
      start({ type: "thinking", thinking: "", signature: "" });
      for (const thinking of halves(block.thinking)) delta({ type: "thinking_delta", thinking });
      if (block.signature) delta({ type: "signature_delta", signature: block.signature });
    } else if (block.type === "tool_use") {
      start({ type: "tool_use", id: block.id, name: block.name, input: {} });
      for (const partial_json of halves(JSON.stringify(block.input) ?? "")) delta({ type: "input_json_delta", partial_json });
    } else start(block);
    onEvent({ type: "content_block_stop", index });
  });
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((done, fail) => {
    const stop = () => {
      clearTimeout(timer);
      fail(new ModelError("aborted", "stopped"));
    };
    // `hang`: a timer keeps the test's process alive until somebody aborts, or the test's own timeout says so.
    const timer = setTimeout(
      () => {
        signal.removeEventListener("abort", stop);
        done();
      },
      Number.isFinite(ms) ? ms : 2 ** 31 - 1,
    );
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

/** The last thing said, for a test's error message and for `when`. */
export function lastWords(messages: Message[]): string {
  const block = messages.at(-1)?.content.at(-1);
  if (!block) return "";
  if (block.type === "text") return block.text;
  if (block.type === "tool_result") return typeof block.content === "string" ? block.content : block.content.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n");
  return `[${block.type}]`;
}
