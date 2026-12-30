import { type Component, type Focusable, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ChatStep } from "../../../space/agents/steps.ts";
import type { Decision } from "../types.ts";
import { AnswerLine, Choices, type Row } from "./list.ts";
import type { Strings } from "./strings.ts";
import { accent, bold, clean, dim, hang, oneLine, warn } from "./theme.ts";

/**
 * What stands in the editor's place while the agent waits for the person: an approval, or questions.
 * Which keys reach it is decided in keys.ts; without the focus it says that they go to the draft.
 */
export interface Prompt extends Component, Focusable {
  /** The list it stands on; null while a line for words of one's own is open. */
  readonly choices: Choices | null;
  /** Which of its questions it is at. */
  readonly part: number;
}

/** ai-space's own questions (`RunRegistry.askPerson`) take no "for this session". */
const OWN_TOOL = "AI Space";

export class ApprovalPrompt implements Prompt {
  focused = false;
  readonly part = 0;
  readonly choices: Choices;
  private readonly answers: { row: Row; decision: Decision }[];

  constructor(private readonly step: ChatStep, private readonly t: Strings, private readonly lang: "en" | "zh", private readonly decide: (decision: Decision) => void) {
    this.answers = [
      { row: { label: t.allowOnce }, decision: { decision: "allow" } },
      ...(step.name === OWN_TOOL ? [] : [{ row: { label: t.allowSession }, decision: { decision: "allow", scope: "session" } as const }]),
      ...(step.always ? [{ row: { label: t.allowAlways }, decision: { decision: "allow", scope: "always" } as const }] : []),
      { row: { label: t.deny }, decision: { decision: "deny" } },
    ];
    this.choices = new Choices(this.answers.map((a) => a.row));
  }

  handleInput(data: string): void {
    const picked = this.choices.key(data);
    if (picked === "cancel") this.decide({ decision: "deny" });
    else if (picked !== null) this.decide(this.answers[picked]!.decision);
  }

  invalidate(): void {}

  render(width: number): string[] {
    const { step, t } = this;
    const said = this.lang === "zh" && step.zh ? step.zh : { title: step.text, detail: step.output };
    // In full, and behind a bar of its own: nothing in it can pass for a line of this prompt.
    const what = clean(said.title).trimEnd().split("\n").flatMap((line) => hang(dim("│ "), dim("│ "), line || " ", width, 2));
    const body = step.body ? clean(step.body).trimEnd().split("\n").flatMap((line) => hang(dim("│ "), dim("│   "), line ? `  ${line}` : " ", width, 4)) : [];
    const why = clean(said.detail ?? "").trim();
    return [
      ...hang(`${warn("?")} `, "  ", bold(t.approve(oneLine(step.name))), width, 2),
      ...what,
      ...body,
      ...(why ? why.split("\n").flatMap((line, i) => hang(dim("│ "), dim("│ "), dim(i ? line || " " : t.pair(t.why, line)), width, 2)) : []),
      ...this.choices.render(width, this.focused),
      ...wrapTextWithAnsi(dim(`  ${this.focused ? t.approvalKeys : t.writingKeys}`), width),
    ];
  }
}

/** The questions one after another; each is answered with options, or with words of the person's own. */
export class QuestionPrompt implements Prompt {
  private readonly answers: Record<string, string[]> = {};
  part = 0;
  private list!: Choices;
  private line: AnswerLine | null = null;
  private on = false;

  constructor(private readonly step: ChatStep, private readonly t: Strings, private readonly decide: (decision: Decision) => void) {
    this.ask();
  }

  get focused(): boolean {
    return this.on;
  }

  set focused(on: boolean) {
    this.on = on;
    if (this.line) this.line.focused = on;
  }

  get choices(): Choices | null {
    return this.line ? null : this.list;
  }

  private get question() {
    return this.step.questions![this.part]!;
  }

  private ask(): void {
    const q = this.question;
    this.list = new Choices([...q.options, { label: this.t.ownAnswer }], q.multiSelect);
    this.line = null;
    if (!q.options.length) this.type();
  }

  private type(): void {
    this.line = new AnswerLine();
    this.line.focused = this.on;
  }

  private answer(own?: string): void {
    const q = this.question;
    // The words sent are the option's as the agent wrote it, not as it was cleaned for the screen.
    const picked = q.multiSelect || own === undefined ? [...this.list.marked].sort((a, b) => a - b).flatMap((i) => q.options[i]?.label ?? []) : [];
    this.answers[q.id] = [...picked, ...(own === undefined ? [] : [own])];
    if (++this.part < this.step.questions!.length) this.ask();
    else {
      this.part--;
      this.decide({ decision: "allow", answers: this.answers });
    }
  }

  handleInput(data: string): void {
    const own = this.question.options.length;
    if (this.line) {
      const said = this.line.key(data);
      if (said === "cancel" && own) this.line = null;
      else if (said === "cancel") this.decide({ decision: "deny" });
      else if (said) this.answer(said.text);
      return;
    }
    const picked = this.list.key(data);
    if (picked === "cancel") return this.decide({ decision: "deny" });
    // Marking the last row of several means the same as picking it: words of one's own.
    if (picked === own || this.list.marked.delete(own)) return this.type();
    if (picked === null) return;
    // Enter takes the row it is on, unless several were marked.
    if (!this.question.multiSelect) this.list.marked.clear();
    if (!this.list.marked.size) this.list.marked.add(picked);
    this.answer();
  }

  invalidate(): void {}

  render(width: number): string[] {
    const { t } = this;
    const q = this.question;
    const keys = !this.on ? t.writingKeys : this.line ? (q.options.length ? t.typeKeys : t.typeOnlyKeys) : q.multiSelect ? t.manyKeys : t.oneKeys;
    return [
      ...hang(`${warn("?")} `, "  ", `${bold(t.question(this.part + 1, this.step.questions!.length))}${q.header ? ` ${dim("·")} ${accent(oneLine(q.header))}` : ""}`, width, 2),
      ...clean(q.question).trim().split("\n").flatMap((line) => hang(dim("│ "), dim("│ "), line || " ", width, 2)),
      ...(this.line ? this.line.render(width) : this.list.render(width, this.on)),
      ...wrapTextWithAnsi(dim(`  ${keys}`), width),
    ];
  }
}
