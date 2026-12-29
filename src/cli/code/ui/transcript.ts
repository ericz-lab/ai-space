import { homedir } from "node:os";
import { type Component, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ChatStep } from "../../../space/agents/steps.ts";
import type { TodoItem } from "../../../space/agents/todos.ts";
import type { CodeTurn, CodeView, Place } from "../types.ts";
import { planLines, withoutPlan } from "./plan.ts";
import { isRead, personLines, type StepContext, StepLines } from "./steps.ts";
import { onWindows, type Strings } from "./strings.ts";
import { bad, bold, clean, dim, hang, oneLine, warn } from "./theme.ts";

/** The conversation above the editor: a short head, then its turns. */

/** A directory as a person says it: `~` for the home of this machine. */
export const dirOf = (place: Place): string => {
  const home = homedir();
  return oneLine(place.machine === null && (place.path === home || place.path.startsWith(`${home}/`)) ? `~${place.path.slice(home.length)}` : place.path);
};

/** Drawn once with what held at the start; the footer says what holds now. */
export const headLines = (view: CodeView, t: Strings, width: number): string[] => [
  `${bold("AI Space")} ${dim("·")} ${bold(oneLine(view.place.project))}`,
  dim([dirOf(view.place), view.place.machine && t.on(oneLine(view.place.machine))].filter(Boolean).join(" ")),
  dim(`${oneLine(view.modelLabel) || t.defaultModel} · ${t.perm[view.permission]}`),
  dim(t.hints(onWindows())),
].filter(Boolean).flatMap((line) => wrapTextWithAnsi(line, width));

/** Steps in the order they came, a run of finished or running reads as one. */
const rows = (steps: ChatStep[]): ChatStep[][] => {
  const out: ChatStep[][] = [];
  for (const step of steps) {
    const last = out.at(-1);
    if (last && isRead(step) && isRead(last[0]!)) last.push(step);
    else out.push([step]);
  }
  return out;
};

class TurnLines implements Component {
  private drawn?: CodeTurn;
  private width = 0;
  private lines: string[] = [];
  private readonly steps = new Map<string, StepLines>();

  /** The list it wrote, as it left it. It follows from this turn and the ones before, so a new one comes with a new `turn`. */
  plan: TodoItem[] = [];

  constructor(public turn: CodeTurn, private readonly c: StepContext) {}

  invalidate(): void {
    this.drawn = undefined;
  }

  render(width: number): string[] {
    if (this.drawn === this.turn && this.width === width) return this.lines;
    const { turn, c } = this;
    const live = turn.end === "running";
    const lines = ["", ...(turn.person === null ? [dim(truncateToWidth(`• ${c.t.backgroundTurn}`, width, "…"))] : personLines(turn.person, width))];
    let tight = false;
    const { plan } = this;
    for (const row of rows(withoutPlan(turn.steps))) {
      const id = row[0]!.id;
      const kept = this.steps.get(id) ?? new StepLines();
      this.steps.set(id, kept);
      const drawn = kept.render(row, live, c, width);
      if (!drawn.length) continue;
      // Calls stack; words get air around them.
      const stacks = row[0]!.kind === "tool" || row[0]!.kind === "approval" || row[0]!.kind === "delegation";
      if (!(tight && stacks)) lines.push("");
      for (const line of drawn) lines.push(line);
      tight = stacks;
    }
    // While the turn runs its plan stands above the editor (screen.ts): each update would change lines that have
    // scrolled away by then, and the terminal can only redraw those together with what stood before this program.
    if (!live && plan.length) lines.push("", ...planLines(plan, false, c.t, width));
    if (turn.end === "stopped") lines.push("", dim(`■ ${c.t.endStopped}`));
    if (turn.end === "failed") lines.push("", ...hang(`${bad("✗")} `, "  ", turn.error ? c.t.pair(bad(c.t.endFailed), clean(turn.error).trim()) : bad(c.t.endFailed), width, 2));
    if (turn.end === "lost") lines.push("", ...hang(`${warn("!")} `, "  ", turn.error ? c.t.pair(warn(c.t.endLost), clean(turn.error).trim()) : warn(c.t.endLost), width, 2));
    [this.drawn, this.width, this.lines] = [turn, width, lines];
    return lines;
  }
}

/** All turns, one after another. A turn that is the same object as before keeps its lines. */
export class Transcript implements Component {
  private turns: TurnLines[] = [];

  constructor(private readonly head: CodeView, private readonly c: StepContext) {}

  show(turns: CodeTurn[], plans: ReadonlyMap<string, TodoItem[]>): void {
    const known = new Map(this.turns.map((x) => [x.turn.id, x]));
    this.turns = turns.map((turn) => {
      const kept = known.get(turn.id) ?? new TurnLines(turn, this.c);
      kept.turn = turn;
      kept.plan = plans.get(turn.id) ?? [];
      return kept;
    });
  }

  invalidate(): void {
    for (const turn of this.turns) turn.invalidate();
  }

  render(width: number): string[] {
    const lines = headLines(this.head, this.c.t, width);
    for (const turn of this.turns) for (const line of turn.render(width)) lines.push(line);
    return lines;
  }
}
