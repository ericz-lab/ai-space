import { splitChoices } from "../../space/agents/choices.ts";
import type { ChatStep } from "../../space/agents/steps.ts";
import type { CodeSession, CodeTurn, CodeView } from "./types.ts";
import { type Ctx, EXIT } from "../types.ts";

/**
 * `space -p`: one message, its answer on stdout as it is written, and the exit code of how it ended
 * (docs/cli.md#one-message-space--p). What the agent does meanwhile goes to stderr.
 */

/** Ctrl+C, as a shell reports it. */
export const INTERRUPTED = 130;
/** A denial the Space did not take is tried this often before the turn is stopped, so `--deny` never hangs. */
const DENY_TRIES = 3;

export type PrintOptions = {
  /** Deny every approval and question instead of waiting for the person. */
  deny: boolean;
  /** Calls back at each Ctrl+C; returns how to let go of it. */
  interrupts: (pressed: () => void) => () => void;
  /** Leave at once (the second Ctrl+C). */
  exit: (code: number) => void;
  /** Between two tries to deny. */
  retryMs?: number;
};

/** What an agent writes must not move a terminal's cursor or turn its text around: control characters go, but for tab and newline. */
const harmless = (text: string): string => text.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, (c) => (c === "\n" || c === "\t" ? c : ""));

/** The first line of a text, cut to what fits beside a tool's name. */
const line = (text: string, max = 100): string => {
  const first = harmless(text).trim().split("\n")[0]!.trim();
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
};

/**
 * Text blocks on stdout as they grow: a blank line between two, no blank lines around them. The white
 * space at a block's end is held back until more of it comes, so the output ends in one newline.
 */
class Answer {
  /** What was written of each block, in order. */
  private readonly blocks = new Map<string, string>();
  private current = "";
  /** Something is written and its line is not ended. */
  private open = false;

  /** `write`: null keeps the text only. `terminal`: a person reads it there, so nothing in it may steer the terminal. */
  constructor(private readonly write: ((chunk: string) => void) | null, private readonly terminal: boolean) {}

  /** `live`: the block is still written. The line of answers to press belongs to the panel and the screen. */
  add(key: string, text: string, live: boolean): void {
    const now = splitChoices(this.terminal ? harmless(text) : text, live).text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
    const had = this.blocks.get(key) ?? "";
    if (had.startsWith(now)) return;
    // A final text that is not what streamed is written whole, below: what is out cannot be taken back.
    const goesOn = had !== "" && key === this.current && now.startsWith(had);
    if (!goesOn && this.current) this.write?.(this.open ? "\n\n" : "\n");
    this.write?.(goesOn ? now.slice(had.length) : now);
    this.blocks.set(key, now);
    this.current = key;
    this.open = true;
  }

  /** End the line on stdout, so that one on stderr does not go on in it on a terminal that shows both. */
  endLine(): void {
    if (this.open) this.write?.("\n");
    this.open = false;
  }

  get text(): string {
    return [...this.blocks.values()].join("\n\n");
  }
}

type At = { turn: CodeTurn; step: ChatStep };

/**
 * The steps that answer `message`: those of the turn it began and of every later one, or, added to a
 * turn that ran already, those after the place where the agent read it. Null until it is there.
 * `before`: the turns there were when it was sent; one that ran then may still be read from its beginning.
 */
function answerTo(message: string, turns: CodeTurn[], before: CodeTurn[]): At[] | null {
  const steps = (some: CodeTurn[]): At[] => some.flatMap((turn) => turn.steps.map((step) => ({ turn, step })));
  const was = (t: CodeTurn) => before.find((b) => b.id === t.id);
  const own = turns.findIndex((t) => !was(t) && t.person?.trim() === message);
  if (own >= 0) return steps(turns.slice(own));
  const all = steps(turns.filter((t) => (was(t)?.end ?? "running") === "running"));
  const read = all.findLastIndex(({ step }) => step.kind === "steer" && step.text.trim() === message);
  return read < 0 ? null : all.slice(read + 1);
}

export async function printTurn(ctx: Ctx, session: CodeSession, message: string, opts: PrintOptions): Promise<number> {
  const { io, flags } = ctx;
  const answer = new Answer(flags.json ? null : io.write, Boolean(io.stdoutTTY) && !flags.json);
  const say = (text: string) => {
    if (io.stdoutTTY && !flags.json) answer.endLine();
    io.err(text);
  };
  const progress = (text: string) => {
    if (io.stderrTTY && !flags.quiet) say(text);
  };

  let giveUp: (e: Error) => void;
  const gaveUp = new Promise<Error>((resolve) => (giveUp = resolve));
  let leave: () => void;
  const interrupt = new Promise<void>((resolve) => (leave = resolve));
  let interrupted = false;
  const letGo = opts.interrupts(() => {
    if (interrupted) return opts.exit(INTERRUPTED);
    interrupted = true;
    say("space: stopping the turn; Ctrl+C again leaves at once");
    leave();
  });

  const { turns: before, running: wasRunning } = session.view();
  const seen = new Set<string>();
  let retrying = false;

  const deny = async (turn: CodeTurn, step: ChatStep) => {
    const waits = () => session.view().turns.find((t) => t.id === turn.id)?.steps.find((s) => s.id === step.id)?.state === "waiting";
    for (let i = 1; ; i++) {
      try {
        await session.answer(step.id, { decision: "deny" });
        return;
      } catch (e) {
        // Answered elsewhere, or its turn is over.
        if (!waits()) return;
        if (i === DENY_TRIES) {
          giveUp(new Error(`could not deny a request, so the turn was stopped: ${(e as Error).message}`));
          return;
        }
        await Bun.sleep(opts.retryMs ?? 1_000);
      }
    }
  };

  const show = () => {
    const view = session.view();
    if (retrying !== (view.connection === "retrying")) {
      retrying = !retrying;
      if (retrying) progress("space: the line to the Space dropped; taking it up again");
    }
    for (const { turn, step } of answerTo(message, view.turns, before) ?? []) {
      const key = `${turn.id} ${step.id}`;
      if (step.kind === "text") answer.add(key, step.text, step.state === "running");
      if ((step.kind === "tool" || step.kind === "delegation") && !seen.has(key)) {
        seen.add(key);
        progress(`· ${[step.name, line(step.text)].filter(Boolean).join(": ")}`);
      }
    }
    // Also of a turn the message waits behind: it would wait forever.
    for (const turn of view.turns.filter((t) => t.end === "running")) {
      for (const step of turn.steps) {
        const key = `${turn.id} ${step.id}`;
        if (step.kind !== "approval" || step.state !== "waiting" || seen.has(key)) continue;
        seen.add(key);
        const what = line(step.questions?.[0]?.question || step.text || step.name);
        if (opts.deny) {
          say(`space: denying: ${what}`);
          void deny(turn, step);
        } else {
          say(`space: waiting for your answer: ${what}`);
          say(`space: answer it in the panel or on the phone (${sessionName(view)}); the turn waits. --deny denies every request instead`);
        }
      }
    }
  };

  const unsubscribe = session.subscribe(show);
  try {
    const sending = session.send(message);
    sending.catch(() => {});
    const early = await Promise.race([sending, interrupt, gaveUp]);
    // A Ctrl+C before the turn is there: what the Space is about to have can only be stopped once it has it.
    if (!early && !session.view().running) await sending;
    const settled = session.settled();
    settled.catch(() => {});
    const first = early ?? (await Promise.race([interrupted ? undefined : settled, interrupt, gaveUp]));
    const failure = first instanceof Error ? first : undefined;
    const turn = first && !(first instanceof Error) ? first : null;
    if (interrupted || failure) {
      await session.stop().catch((e: Error) => say(`space: the turn may still run (${e.message})`));
    }
    show();
    const view = session.view();
    // A runtime that took the message into its turn without telling where: the turn's last words.
    if (wasRunning && !answerTo(message, view.turns, before)) {
      const last = view.turns.at(-1)?.steps.findLast((s) => s.kind === "text");
      if (last) answer.add("last", last.text, false);
    }
    if (!flags.json) answer.endLine();
    const end = interrupted ? "stopped" : failure ? "failed" : (turn?.end ?? "lost");
    const error = interrupted
      ? null
      : failure
        ? failure.message
        : end === "failed"
          ? (turn?.error ?? "the turn failed")
          : end === "stopped"
            ? "the turn was stopped"
            : end === "done"
              ? null
              : `the Space no longer says how the turn ended; ${sessionName(view)} holds what there is`;
    if (flags.json) ctx.print.data({ machine: view.place.machine, session: view.session, title: view.title, end, text: answer.text, error });
    if (error) io.err(`space: ${error}`);
    if (view.session !== null) progress(`${sessionName(view)}; go on with it: space --resume ${resumeId(view)}`);
    return interrupted ? INTERRUPTED : end === "done" ? EXIT.ok : EXIT.failed;
  } finally {
    unsubscribe();
    letGo();
    session.close();
  }
}

/** What `--resume` takes for the conversation of a view. */
const resumeId = (view: CodeView): string => `${view.place.machine === null ? "" : `${view.place.machine}/`}${view.session}`;

const sessionName = (view: CodeView): string => `session #${view.session ?? "?"}${view.place.machine === null ? "" : ` on ${view.place.machine}`}`;
