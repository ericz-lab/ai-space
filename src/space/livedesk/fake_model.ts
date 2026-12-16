import { Cancelled, type OperatorMessage, type OperatorModel, type OperatorReply, type RealtimeAdapter, type RealtimeEvent, type RealtimeOpen, type RealtimeSession, type Scheduling, type ToolCall, type ToolDecl } from "./types.ts";

/**
 * The dry run's model (docs/livedesk.md#trying-it-without-a-model, `SPACE_LIVEDESK_FAKE=1`): a scripted
 * `RealtimeAdapter` that needs no vendor and no key, so the whole path (the client's overlay, its speaker,
 * the session core, the action queue, the tools) can be seen working. index.ts pairs it with
 * `FakeDeskHost`, which records input and never injects it.
 *
 * On start it says a line (a caption and a short tone as its "speech"), then calls `note`, a `computer`
 * batch of `move` lines only, and `ui_snapshot` (each only when the session declared it), then ends its
 * turn. A typed message gets its words back as a caption. Microphone audio and frames are counted, not
 * heard. In operator mode (docs/livedesk.md#the-operator) it hands the moves to `operate` instead, and
 * `FakeOperatorModel` plays the Operator.
 */

/** The model name a dry run reports and writes in the log. */
export const FAKE_MODEL = "fake/dry-run";
/** The rate of the tone, as Gemini Live speaks. */
export const FAKE_AUDIO_RATE = 24_000;

export const FAKE_GREETING = "This is a Live Desk dry run: no model is listening. Watch the pointer and the note.";

export type FakeModelOptions = {
  /** Between the script's steps; tests pass 0. */
  stepMs?: number;
  log?: (line: string) => void;
};

/** A short 440 Hz tone, signed 16-bit little-endian mono PCM, in 100 ms pieces. */
export function tone(ms = 400, rate = FAKE_AUDIO_RATE): Uint8Array[] {
  const samples = Math.round((rate * ms) / 1000);
  const all = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    // A soft start and end, so the speaker does not click.
    const edge = Math.min(1, i / 480, (samples - i) / 480);
    all[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 6000 * edge);
  }
  const bytes = new Uint8Array(all.buffer);
  const piece = (rate / 10) * 2;
  const out: Uint8Array[] = [];
  for (let o = 0; o < bytes.length; o += piece) out.push(bytes.slice(o, o + piece));
  return out;
}

export class FakeModel implements RealtimeAdapter {
  constructor(private readonly opts: FakeModelOptions = {}) {}

  async open(o: RealtimeOpen): Promise<RealtimeSession> {
    return new FakeModelSession(o, this.opts);
  }
}

class FakeModelSession implements RealtimeSession {
  private closed = false;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private seq = 0;
  /** Microphone bytes heard, for the log only. */
  private micBytes = 0;
  private readonly declared: Set<string>;

  constructor(
    private readonly o: RealtimeOpen,
    private readonly opts: FakeModelOptions,
  ) {
    this.declared = new Set(o.tools.map((t) => t.name));
    // After open() resolved: the session has its RealtimeSession before the first event.
    this.later(() => this.greet());
  }

  private emit(e: RealtimeEvent): void {
    if (!this.closed) this.o.onEvent(e);
  }

  /** Each step one `stepMs` after the one before. */
  private later(fn: () => void, steps = 1): void {
    const t = setTimeout(() => {
      if (!this.closed) fn();
    }, (this.opts.stepMs ?? 600) * steps);
    this.timers.push(t);
  }

  private greet(): void {
    this.emit({ type: "ready", model: FAKE_MODEL });
    const words = FAKE_GREETING.split(" ");
    const half = words.slice(0, Math.ceil(words.length / 2)).join(" ");
    this.emit({ type: "transcript", role: "assistant", text: half, final: false });
    for (const pcm of tone()) this.emit({ type: "audio", pcm, sampleRate: FAKE_AUDIO_RATE });
    this.emit({ type: "transcript", role: "assistant", text: FAKE_GREETING, final: false });
    this.emit({ type: "transcript", role: "assistant", text: FAKE_GREETING, final: true });
    this.later(() => {
      const calls: ToolCall[] = [];
      const call = (name: string, args: Record<string, unknown>) => {
        if (this.declared.has(name)) calls.push({ id: `fake${++this.seq}`, name, args });
      };
      call("note", { text: "Dry run: nothing on this screen is touched", x: 500, y: 120 });
      call("operate", { task: "Dry run: move the pointer around the screen", app: "Finder" });
      // Moves only: the fake desk records them, and nothing would click even on a real one.
      if (!this.declared.has("operate")) call("computer", { commands: "move 300 300\nmove 700 300\nmove 700 700\nmove 300 700\nmove 500 500" });
      call("ui_snapshot", {});
      if (calls.length) this.emit({ type: "toolCall", calls });
      this.later(() => this.emit({ type: "turnComplete" }), 2);
    });
  }

  sendAudio(pcm: Uint8Array): void {
    this.micBytes += pcm.byteLength;
  }

  sendFrame(): void {}

  sendImage(): void {}

  sendText(text: string): void {
    if (this.closed) return;
    // The session's own lines to the model (an interrupt, a resume) are not the person's words: no echo.
    if (/^The person /.test(text)) return;
    this.later(() => {
      this.emit({ type: "transcript", role: "assistant", text: `You said: ${text}`, final: true });
      this.emit({ type: "turnComplete" });
    });
  }

  sendToolResult(call: Pick<ToolCall, "id" | "name">, result: unknown, scheduling: Scheduling): void {
    this.opts.log?.(`fake model: ${call.name} answered (${scheduling}): ${JSON.stringify(result).slice(0, 200)}`);
  }

  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.opts.log?.(`fake model closed (${reason ?? "no reason"}), ${Math.round(this.micBytes / 32_000)} s of microphone heard`);
  }
}

/** The dry run's Operator model, as the status names it. */
export const FAKE_OPERATOR = "fake/operator";

/** One scripted answer: the step number (from 1), the request; a call, several, or words alone. */
export type OperatorScript = (n: number, req: { messages: OperatorMessage[]; tools: ToolDecl[] }) => Omit<OperatorReply, "ms"> | Promise<Omit<OperatorReply, "ms">>;

/**
 * A scripted Operator model (docs/livedesk.md#the-operator): no vendor, no key. The dry run's script moves
 * the pointer twice and finishes with needs_person (a move changes nothing, so a done would be refused); tests
 * give their own. `delayMs` before each answer; an abort ends the wait with `Cancelled`.
 */
export class FakeOperatorModel implements OperatorModel {
  readonly model = FAKE_OPERATOR;
  readonly requests: { messages: OperatorMessage[]; tools: ToolDecl[] }[] = [];
  finished: Parameters<NonNullable<OperatorModel["finish"]>>[0] | undefined;

  constructor(
    private readonly script: OperatorScript = dryRunScript,
    private readonly delayMs = 0,
  ) {}

  async step(req: { messages: OperatorMessage[]; tools: ToolDecl[]; signal: AbortSignal }): Promise<OperatorReply> {
    this.requests.push({ messages: req.messages, tools: req.tools });
    if (req.signal.aborted) throw new Cancelled();
    if (this.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.delayMs);
        req.signal.addEventListener("abort", () => (clearTimeout(t), reject(new Cancelled())), { once: true });
      });
    }
    const out = await this.script(this.requests.length, req);
    if (req.signal.aborted) throw new Cancelled();
    return { ...out, ms: this.delayMs };
  }

  finish(run: Parameters<NonNullable<OperatorModel["finish"]>>[0]): void {
    this.finished = run;
  }
}

const dryRunScript: OperatorScript = (n) => {
  const call = (name: string, args: Record<string, unknown>): Omit<OperatorReply, "ms"> => ({ calls: [{ id: `fop${n}`, name, args }] });
  if (n === 1) return call("computer", { commands: "move 350 400" });
  if (n === 2) return call("computer", { commands: "move 650 400" });
  return call("finish", { outcome: "needs_person", summary: "Dry run: the Operator only moved its pointer; no model is behind it." });
};
