import { stat } from "node:fs/promises";
import { splitChoices } from "../agents/choices.ts";
import type { FileMemory, PermissionMode, Todo } from "./types.ts";

/**
 * Short words of the harness to the model, put into the messages (never the system prompt, whose bytes stay the same).
 * Each is said when something the model cannot see has changed or been forgotten, and then not again: a line that
 * comes with every step is read as noise, and costs its tokens at every step after it. The texts here are bare; the
 * loop puts them in `<system-reminder>`.
 */

/** Model calls without a change of the step list before the model is asked about it. */
const STALE_AFTER = 8;
/** File writes without one: a model that sends several files in an answer is steps ahead of the list long before that. */
const STALE_WRITES = 3;
/** The part of the way to a compaction from which the model is told that a summary is near. */
const NEAR_LIMIT = 0.85;

const planMode = (person: boolean) => [
  "Plan mode is on. The person wants to approve a plan before anything changes.",
  "- Change nothing: no edits, no commands that write, install, commit or start something. Read, search, and run commands that only read.",
  "- First find out how the code does it today. Read the files the change touches; do not plan from their names.",
  ...(person
    ? [
        "- If the plan depends on a decision only the person can make, ask with AskUserQuestion.",
        "- When the plan is ready, call ExitPlanMode with it. That shows it to the person; do not write the plan as your answer and do not ask in words whether it is all right.",
        "- When the person only asks a question that needs no change, answer it and do not call ExitPlanMode.",
      ]
    : ["- Nobody can approve it during this run: when the plan is ready, give it as your answer."]),
].join("\n");

/** What the engine knows before a model call. */
export type Facts = {
  mode: PermissionMode;
  todos: Todo[];
  /** The conversation's size as a part of the one at which it is compacted (`compactAt`); from 1 on that happens before the next answer. */
  used?: number;
  /** Files the agent has seen that changed since (`changedOutside`). */
  changed?: { path: string; mtimeMs: number }[];
  /** Calls that wrote a file since the last model call. */
  writes?: number;
  /** The person's local day, as the environment section has it (`localDay`). */
  day?: string;
};

const openSteps = (todos: Todo[]) => todos.filter((t) => t.status !== "completed");
const listed = (todos: Todo[]) => todos.map((t) => `- [${t.status}] ${t.content}`).join("\n");

export class Reminders {
  private mode: PermissionMode | null = null;
  private newTurn = false;
  private list = "[]";
  private quiet = 0;
  private writes = 0;
  /** How often the model was told of the writes and left the list as it is: a step may take many edits, so it is told ever later. */
  private ignored = 0;
  private near = false;
  private asked = false;
  /** The step list was written in this turn, so its open steps are this turn's work. */
  private written = false;
  private told = new Map<string, number>();

  private day: string | undefined;
  private person: boolean;

  /** `day`: the one in the system prompt. `person`: somebody can answer, so the agent has AskUserQuestion and ExitPlanMode. */
  constructor(o: { day?: string; person?: boolean } = {}) {
    this.day = o.day;
    this.person = o.person ?? true;
  }

  /** The person said something: a new turn starts. */
  turn(): void {
    this.newTurn = true;
    this.asked = this.written = false;
  }

  /** The messages before were replaced by a summary: what they had been told is gone with them. */
  compacted(): void {
    this.mode = null;
    this.near = false;
    this.quiet = 0;
  }

  /** What to add to the messages before the next model call; mostly nothing. */
  next(facts: Facts): string[] {
    const out: string[] = [];
    if (facts.mode === "plan") {
      if (this.mode !== "plan") out.push(planMode(this.person));
      else if (this.newTurn) out.push(`Plan mode is still on: change nothing, and ${this.person ? "call ExitPlanMode" : "answer with the plan"} when it is ready.`);
    } else if (this.mode === "plan") out.push("Plan mode is off. You may change files now.");
    this.mode = facts.mode;
    // What the list is when the turn begins, an earlier one left: perhaps one the person stopped.
    if (!this.newTurn && JSON.stringify(facts.todos) !== this.list) this.written = true;
    this.newTurn = false;

    const changed = (facts.changed ?? []).filter((c) => this.told.get(c.path) !== c.mtimeMs);
    for (const c of changed) this.told.set(c.path, c.mtimeMs);
    if (changed.length) {
      const shown = changed.slice(0, 10).map((c) => `- ${c.path}`);
      if (changed.length > shown.length) shown.push(`- and ${changed.length - shown.length} more`);
      out.push(`These files changed after you read them, by the person, a command or another program:\n${shown.join("\n")}\nThe change is meant: do not undo it. Read a file again before you edit it or rely on what it said.`);
    }

    this.standing(facts, out);

    const used = facts.used ?? 0;
    if (used >= NEAR_LIMIT && used < 1 && !this.near) {
      this.near = true;
      out.push(`The conversation has reached ${Math.round(used * 100)}% of the length at which its earlier part is replaced by a summary, and you go on from there. Keep the step list true, and read only the parts of files you need.`);
    } else if (used < NEAR_LIMIT) this.near = false;

    if (facts.day && this.day && facts.day !== this.day) out.push(`The date has changed: it is ${facts.day} now.`);
    this.day = facts.day ?? this.day;
    return out;
  }

  /** The step list has not followed the work: what the model does next is easier to steer than what it did. */
  private standing({ todos, writes = 0 }: Facts, out: string[]): void {
    const list = JSON.stringify(todos);
    const open = openSteps(todos);
    if (list !== this.list || !open.length) {
      this.list = list;
      this.quiet = this.writes = 0;
      this.ignored = 0;
      return;
    }
    this.quiet++;
    this.writes += writes;
    // With one step left there is nothing to move on to; the end of the turn asks about it.
    if (this.writes >= STALE_WRITES * Math.max(1, 2 ** (this.ignored - 1)) && open.length > 1) {
      const active = todos.find((t) => t.status === "in_progress");
      out.push(`You changed files ${this.writes} times since the step list last changed, and it still says ${active ? `"${active.content}" is in progress` : "that no step is in progress"}. The person sees only that. Begin your next answer with TodoWrite: what is done completed, the step you are on in_progress; then go on in the same answer. Only if all those changes belong to this one step, leave the list.`);
      this.ignored++;
    } else if (this.quiet >= STALE_AFTER) {
      out.push(`The step list has not changed for a while:\n${listed(todos)}\nIf a step is done, or the plan is different or no longer wanted, call TodoWrite with the whole list as it stands. If it is right, go on.`);
    } else return;
    this.quiet = this.writes = 0;
  }

  /**
   * The model wants to end its turn with this reply: what to answer it when steps are still open, once per turn;
   * undefined to let it end (`LoopOptions.unfinished`). A reply that asks the person something may leave steps open,
   * and steps of an earlier turn are the person's to take up again.
   */
  unfinished(todos: Todo[], reply: string, mode: PermissionMode): string | undefined {
    const open = openSteps(todos);
    if (!open.length || !this.written || this.asked || mode === "plan") return undefined;
    const said = splitChoices(reply);
    if (said.choices.length || /[?？]["'”’)）*_]*\s*$/.test(said.text)) return undefined;
    this.asked = true;
    return `You ended your turn, but the step list still has open steps:\n${listed(open)}\nFor each: if it is done, mark it completed with TodoWrite. If it is not done, do it now. If it cannot or should not be done, leave it open and say why. Then give the person your final answer again, complete: they read the last one.`;
  }
}

/** Which of these files, known to the agent, are not as it last saw them; a deleted one is left to the tool that needs it. */
export async function changedOutside(files: FileMemory, paths: Iterable<string>): Promise<{ path: string; mtimeMs: number }[]> {
  const all = await Promise.all(
    [...new Set(paths)].map(async (path) => {
      const seen = files.seen(path);
      const now = seen && (await stat(path).catch(() => null));
      return now && now.mtimeMs !== seen.mtimeMs ? [{ path, mtimeMs: now.mtimeMs }] : [];
    }),
  );
  return all.flat();
}
