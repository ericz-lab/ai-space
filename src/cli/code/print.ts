import { splitChoices } from "../../space/agents/choices.ts";
import type { ChatStep } from "../../space/agents/steps.ts";
import type { CodeSession, CodeTurn, CodeView } from "./types.ts";
import { harmless } from "../code.ts";
import { type Ctx, EXIT } from "../types.ts";

/**
 * `space -p`: one message, its answer on stdout as it is written, and the exit code of how it ended
 * (docs/cli.md#one-message-space--p). What the agent does meanwhile goes to stderr.
 */

/** Nobody reads stdout any more (`| head -1`): as a shell reports a tool that SIGPIPE ended. */
const UNREAD_OUTPUT = 141;
/** A denial the Space did not take is tried this often before the turn is stopped, so `--deny` never hangs. */
const DENY_TRIES = 3;
/** How long the line to the Space may stay down before the turn is given up as lost. */
const AWAY_MS = 5 * 60_000;

export type PrintOptions = {
  /** Deny every approval and question instead of waiting for the person. */
  deny: boolean;
  /** Calls back with the exit code at each Ctrl+C (130) and SIGTERM (143); returns how to let go of them. */
  interrupts: (stop: (code: number) => void) => () => void;
  /** Leave at once (the second Ctrl+C). */
  exit: (code: number) => void;
  /** Between two tries to deny. */
  retryMs?: number;
  awayMs?: number;
};

/** Why the wait for the turn ended before the turn did. */
type Cut = { why: "signal"; code: number } | { why: "stuck"; error: string } | { why: "away" } | { why: "unread output" };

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

const plain = (text: string): string => text.replace(/\r\n?/g, "\n").trim();
/** Whether the agent read `message` here: alone, or with others that the runtime gave it as one, each on lines of its own. */
const holds = (read: string, message: string): boolean => `\n${plain(read)}\n`.includes(`\n${message}\n`);

/**
 * The steps that answer `message`: those of the turn it began and of every later one, or, added to a
 * turn that ran already, those after the place where the agent read it. Null until it did: what a turn
 * says before that, or when it ends without reading it, answers somebody else.
 * `before`: the turns there were when it was sent; one that ran then may still be read from its beginning.
 */
function answerTo(message: string, { turns, unread }: CodeView, before: CodeTurn[], sent: boolean): At[] | null {
  const steps = (some: CodeTurn[]): At[] => some.flatMap((turn) => turn.steps.map((step) => ({ turn, step })));
  const was = (t: CodeTurn) => before.find((b) => b.id === t.id);
  const own = turns.findIndex((t) => !was(t) && t.person !== null && plain(t.person) === message);
  if (own >= 0) return steps(turns.slice(own));
  if (!sent || unread.some((u) => plain(u) === message)) return null;
  const all = steps(turns.filter((t) => (was(t)?.end ?? "running") === "running"));
  const read = all.findLastIndex(({ step }) => step.kind === "steer" && holds(step.text, message));
  return read < 0 ? null : all.slice(read + 1);
}

export async function printTurn(ctx: Ctx, session: CodeSession, words: string, opts: PrintOptions): Promise<number> {
  const { io, flags } = ctx;
  const message = plain(words);
  /** Nobody reads stdout any more: nothing is written then, on either side. */
  let gone = false;
  const write = (chunk: string) => void (gone || io.write(chunk));
  const answer = new Answer(flags.json ? null : write, Boolean(io.stdoutTTY) && !flags.json);
  const say = (text: string) => {
    if (gone) return;
    if (io.stdoutTTY && !flags.json) answer.endLine();
    io.err(harmless(text));
  };
  const progress = (text: string) => {
    if (io.stderrTTY && !flags.quiet) say(text);
  };

  let cut: Cut | undefined;
  let cutOff: (cut: Cut) => void;
  const cutShort = new Promise<Cut>((resolve) => (cutOff = resolve));
  const end = (why: Cut) => cutOff((cut ??= why));
  let over = false;
  const letGo = opts.interrupts((code) => {
    if (over || cut?.why === "signal") return opts.exit(code);
    say("space: stopping the turn; Ctrl+C again leaves at once");
    cut = undefined;
    end({ why: "signal", code });
  });
  io.closed?.(() => {
    gone = true;
    end({ why: "unread output" });
  });

  const { turns: before, running: wasRunning, session: earlier, permission } = session.view();
  // Nobody watches a script's stderr for this, except where nothing will be asked at all.
  if (!flags.quiet && (io.stderrTTY ? earlier !== null || permission !== "ask" : permission === "full")) {
    say(`space: permission ${permission}${wasRunning ? " (the turn that runs now keeps its own)" : ""}`);
  }
  const seen = new Set<string>();
  let sent = false;
  let retrying = false;
  let awayTimer: ReturnType<typeof setTimeout> | undefined;
  let heard: CodeTurn | undefined;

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
          end({ why: "stuck", error: `could not deny a request, so the turn was stopped: ${(e as Error).message}` });
          return;
        }
        await Bun.sleep(opts.retryMs ?? 1_000);
      }
    }
  };

  const show = () => {
    const view = session.view();
    const last = view.turns.at(-1);
    if (retrying !== (view.connection === "retrying")) {
      retrying = !retrying;
      clearTimeout(awayTimer);
      awayTimer = undefined;
      if (retrying) progress("space: the line to the Space dropped; taking it up again");
    }
    // Something of the turn that still arrives is a sign of life, whichever line is down.
    if (retrying && (!awayTimer || last !== heard)) {
      clearTimeout(awayTimer);
      awayTimer = setTimeout(() => end({ why: "away" }), opts.awayMs ?? AWAY_MS);
    }
    heard = last;
    for (const { turn, step } of answerTo(message, view, before, sent) ?? []) {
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
    const sending = session.send(words).then(() => void (sent = true));
    sending.catch(() => {});
    let turn: CodeTurn | null = null;
    await Promise.race([sending, cutShort]);
    if (!cut) {
      show();
      turn = await Promise.race([session.settled(), cutShort.then(() => null)]);
    } else if (cut.why !== "away" && !session.view().running) {
      // The turn is not there yet: what the Space is about to have can only be stopped once it has it.
      await sending.catch(() => {});
    }
    if (cut && cut.why !== "away") await session.stop().catch((e: Error) => say(`space: the turn may still run (${e.message})`));
    show();
    over = true;
    const view = session.view();
    // No answer said yet which session it is: `--resume` alone offers them all.
    const again = `space --resume${view.session === null ? "" : ` ${resumeId(view)}`}`;
    let ending: CodeTurn["end"] = cut ? (cut.why === "away" ? "lost" : cut.why === "stuck" ? "failed" : "stopped") : (turn?.end ?? "lost");
    let error: string | null = null;
    if (cut?.why === "stuck") error = cut.error;
    else if (cut?.why === "away") error = `the Space does not answer any more; the turn may still go on there: ${again} shows it`;
    else if (!cut && ending === "lost") error = `the Space no longer says how the turn ended: ${again} shows what there is`;
    else if (!cut && !answerTo(message, view, before, sent)) {
      ending = "failed";
      error = `the turn ended before the agent read the message, so there is no answer; send it again: ${again} -p "..."`;
    } else if (ending === "failed") error = turn?.error ?? "the turn failed";
    else if (!cut && ending === "stopped") error = "the turn was stopped";
    if (flags.json) {
      const all = JSON.stringify({ machine: view.place.machine, session: view.session, title: view.title, end: ending, text: answer.text, error }, null, 2);
      write(`${io.stdoutTTY ? harmless(all) : all}\n`);
    } else answer.endLine();
    if (error) say(`space: ${error}`);
    if (view.session !== null) progress(`${sessionName(view)}; go on with it: ${again}`);
    // The process ends once this returns, and takes with it what a slow reader has not had yet.
    if (!gone) await Promise.race([io.drained?.(), cut ? new Promise(() => {}) : cutShort]);
    if (gone) return UNREAD_OUTPUT;
    if (cut?.why === "signal") return cut.code;
    return ending === "done" ? EXIT.ok : EXIT.failed;
  } finally {
    clearTimeout(awayTimer);
    unsubscribe();
    letGo();
    session.close();
  }
}

/** What `--resume` takes for the conversation of a view. */
const resumeId = (view: CodeView): string => `${view.place.machine === null ? "" : `${view.place.machine}/`}${view.session}`;

const sessionName = (view: CodeView): string => `session #${view.session ?? "?"}${view.place.machine === null ? "" : ` on ${view.place.machine}`}`;
