import { type Component, CURSOR_MARKER, type Editor, type Focusable, isKeyRelease, isKeyRepeat, matchesKey, type Terminal, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { splitChoices } from "../../../space/agents/choices.ts";
import { type ChatStep, toolVariant } from "../../../space/agents/steps.ts";
import type { TodoItem } from "../../../space/agents/todos.ts";
import { LEVELS, type Level } from "../../../space/permissions/types.ts";
import { CHAT_EFFORTS, type ChatEffort } from "../../../space/runtimes/types.ts";
import type { CodeSession, CodeSpace, CodeView, Decision, ModelOption, Resumable } from "../types.ts";
import { ApprovalPrompt, type Prompt, QuestionPrompt } from "./approval.ts";
import { type Command, commandOf, COMMANDS, Completion } from "./commands.ts";
import { PromptKeys } from "./keys.ts";
import { Picker, type Row } from "./list.ts";
import { Draft, MainScreen } from "./main-screen.ts";
import { OutputView } from "./output.ts";
import { planLines, plansOf } from "./plan.ts";
import { footerLines, FRAME_MS, statusLine, waitingLines } from "./status.ts";
import { onWindows, type Strings, stringsOf } from "./strings.ts";
import { dirsOf } from "./steps.ts";
import { holdTerminal } from "./terminal.ts";
import { accent, bad, bindKeys, bold, clean, dim, editorTheme, errorText, hang, oneLine } from "./theme.ts";
import { Transcript } from "./transcript.ts";

export type ScreenOptions = {
  terminal?: Terminal;
  lang: "en" | "zh";
  /** Serves `/resume`; without it the command is not offered. */
  space?: CodeSpace;
  /** A line shown at the start. */
  notice?: string;
  /** A message sent at once. */
  first?: string;
};
export type ScreenResult = { code: number; next?: { resume: Resumable } | { fresh: true } };

/** How long the second Ctrl+C may take. */
const LEAVE_MS = 2000;
/** How long leaving waits for a message that is still on its way. */
const SEND_GRACE_MS = 3000;

/** What the agent waits on. A step's id is its runtime's count, which may begin again in another turn. */
type Open = { turn: string; step: ChatStep };
const same = (a: Open, b: Open): boolean => a.turn === b.turn && Bun.deepEquals(a.step, b.step);

type Panel = Component & Focusable & { handleInput(data: string): void };

/** One conversation on the screen. Everything it shows comes from `session.view()` or from what the person does here. */
export class CodeScreen {
  private readonly t: Strings;
  private readonly tui: MainScreen;
  private readonly editor: Editor;
  private readonly completion: Completion;
  private readonly transcript: Transcript;
  private view: CodeView;

  /** An approval or question the agent waits on, before anything else. */
  private prompt: (Open & { ui: Prompt }) | null = null;
  private readonly keys: PromptKeys;
  private waiting = 0;
  /** Answered here, until the view says so too; and whether an answer is on its way. */
  private answered: Open[] = [];
  private answering = false;
  /** A list, a confirmation or a tool's output in the editor's place. */
  private panel: Panel | null = null;

  private note: { text: string; error: boolean } | null = null;
  private sending: { text: string; done: Promise<void> }[] = [];
  /** A permission asked for and not in the view yet. */
  private wanted: Level | null = null;
  private models: ModelOption[] = [];
  /** The running turn, its plan, and since when it runs. */
  private turn?: string;
  private plan: TodoItem[] = [];
  private since = Date.now();
  private stopping = false;
  /** Words are being taken back from the session. */
  private taking = false;
  private leaveUntil = 0;
  private timer?: ReturnType<typeof setInterval>;
  private farewell: string[] | null = null;
  private release = () => {};
  private unsubscribe = () => {};

  constructor(private readonly session: CodeSession, private readonly opts: ScreenOptions, private readonly resolve: (result: ScreenResult) => void, private readonly reject: (error: unknown) => void) {
    this.t = stringsOf(opts.lang);
    this.view = session.view();
    bindKeys();
    this.tui = new MainScreen(opts.terminal);
    this.transcript = new Transcript(this.view, { t: this.t, lang: opts.lang, dirs: dirsOf(this.view.place) });
    this.editor = new Draft(this.tui, editorTheme);
    this.completion = new Completion(this.t, (c) => c !== "resume" || !!opts.space, (c) => this.valuesOf(c), (query) => session.files(query));
    this.editor.setAutocompleteProvider(this.completion);
    this.keys = new PromptKeys(this.editor, () => {
      this.focus();
      this.tui.requestRender();
    });
    this.editor.onSubmit = (text) => this.submit(text);
    for (const turn of this.view.turns) if (turn.person) this.editor.addToHistory(turn.person);
    this.tui.addChild(this.transcript);
    this.tui.addChild({ render: (width) => this.below(width), invalidate: () => this.editor.invalidate() });
    this.tui.addInputListener((data) => {
      if (!this.key(data)) return undefined;
      this.tui.requestRender();
      return { consume: true };
    });
    if (opts.notice) this.note = { text: clean(opts.notice), error: false };
  }

  start(): void {
    this.release = holdTerminal(this.tui, (code) => this.end({ code }), (error) => {
      this.letGo();
      this.reject(error);
    });
    this.tui.start();
    this.unsubscribe = this.session.subscribe(() => this.changed());
    this.changed();
    if (this.opts.first) this.submit(this.opts.first);
  }

  // What changed.

  private changed(): void {
    if (this.farewell) return;
    const view = this.session.view();
    this.view = view;
    const turn = view.running ? (view.turns.findLast((x) => x.end === "running") ?? null) : null;
    if (turn?.id !== this.turn) {
      this.turn = turn?.id;
      this.since = turn?.startedAt ?? Date.now();
      this.stopping = false;
      if (this.note?.text === this.t.fromNext) this.note = null;
    }
    const plans = plansOf(view.turns);
    this.plan = (turn && plans.get(turn.id)) ?? [];
    this.transcript.show(view.turns, plans);
    this.ask();
    // The turn ended without reading them, and nobody sends them again. With words queued the next turn begins at
    // once, and a stop would hit that one: they wait for its end.
    if (!view.running && view.unread.length && !view.queued.length && !this.taking) void this.takeBack(this.t.endedUnread);
    if (view.running && !this.timer) this.timer = setInterval(() => this.tui.requestRender(), FRAME_MS);
    if (!view.running) this.still();
    this.tui.requestRender();
  }

  private still(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The first approval or question still open takes the editor's place; one settled elsewhere gives it back. */
  private ask(): void {
    const waits = this.view.turns.flatMap((turn) => (turn.end === "running" ? turn.steps : []).flatMap((step) => (step.kind === "approval" && step.state === "waiting" ? [{ turn: turn.id, step }] : [])));
    this.answered = this.answered.filter((a) => waits.some((w) => same(a, w)));
    const open = waits.filter((w) => !this.answered.some((a) => same(a, w)));
    this.waiting = open.length;
    const { prompt } = this;
    if (!prompt || !open.some((o) => same(o, prompt))) {
      const next = open[0];
      if (!prompt && !next) return this.focus();
      const decide = (decision: Decision) => void this.decide(next!, decision);
      this.prompt = next ? { ...next, ui: next.step.questions?.length ? new QuestionPrompt(next.step, this.t, decide) : new ApprovalPrompt(next.step, this.t, this.opts.lang, decide) } : null;
      this.keys.begin(this.prompt?.ui ?? null);
      this.answering = false;
    }
    this.focus();
  }

  private focus(): void {
    const target = this.prompt ? (this.keys.writing ? this.editor : this.prompt.ui) : (this.panel ?? this.editor);
    if (this.tui.getFocusedComponent() !== target) this.tui.setFocus(target);
  }

  private async decide(open: Open, decision: Decision): Promise<void> {
    if (this.answering) return;
    const { prompt } = this;
    this.answering = true;
    this.note = null;
    try {
      await this.session.answer(open.step.id, decision);
      this.answered.push(open);
    } catch (e) {
      this.say(this.t.answerFailed(errorText(e)), true);
    }
    if (this.prompt === prompt) this.answering = false;
    this.changed();
  }

  // Keys.

  /** Keys the screen itself takes; false leaves one to what has the focus. */
  private key(data: string): boolean {
    if (this.farewell || isKeyRelease(data)) return true;
    const ctrlC = matchesKey(data, "ctrl+c");
    if (ctrlC && isKeyRepeat(data)) return true;
    const armed = this.leaveUntil > Date.now();
    this.leaveUntil = 0;
    if (this.prompt) {
      if (ctrlC) this.leave(armed);
      else this.keys.key(data, this.answering);
      this.focus();
      return true;
    }
    if (this.panel) return false;
    this.keys.writing = true;
    if (ctrlC) {
      const draft = this.editor.getExpandedText();
      if (!draft.trim()) this.leave(armed);
      else {
        // Up brings it back.
        this.editor.addToHistory(draft);
        this.editor.setText("");
      }
      return true;
    }
    if (matchesKey(data, "ctrl+d") && !this.editor.getText()) {
      void this.end({ code: 0 });
      return true;
    }
    if (matchesKey(data, "escape") && !this.editor.isShowingAutocomplete()) {
      if (this.view.running || this.view.unread.length) void this.stop();
      else this.note = null;
      return true;
    }
    if (matchesKey(data, "shift+tab")) {
      const level = this.wanted ?? this.view.permission;
      this.setPermission(level === "ask" ? "edit" : level === "edit" ? "plan" : "ask");
      return true;
    }
    if (matchesKey(data, "ctrl+o")) {
      this.showOutput();
      return true;
    }
    if (matchesKey(data, "enter")) {
      const command = this.completion.overtaken(this.editor.getText());
      if (command) this.editor.setText(`/${command}`);
      return false;
    }
    return matchesKey(data, "tab") && this.nextChoice();
  }

  private leave(armed: boolean): void {
    if (armed) return void this.end({ code: 0 });
    this.leaveUntil = Date.now() + LEAVE_MS;
    setTimeout(() => this.tui.requestRender(), LEAVE_MS + 10).unref();
  }

  /** Tab steps through the answers the last reply offers, in an editor that holds nothing else. */
  private nextChoice(): boolean {
    const choices = this.choices();
    const at = choices.indexOf(this.editor.getText());
    if (!choices.length || (at < 0 && this.editor.getText())) return false;
    this.editor.setText(choices[(at + 1) % choices.length]!);
    return true;
  }

  private choices(): string[] {
    const turn = this.view.turns.at(-1);
    if (this.view.running || turn?.end !== "done" || this.sending.length) return [];
    const last = turn.steps.findLast((s) => s.kind === "text");
    return last ? splitChoices(last.text).choices.map(oneLine).filter(Boolean) : [];
  }

  // What the person asks for.

  private say(text: string, error = false): void {
    this.note = { text, error };
    this.tui.requestRender();
  }

  private submit(text: string): void {
    if (!text.trim()) return;
    this.note = null;
    this.editor.addToHistory(text);
    const command = commandOf(text);
    if (command && (command.name !== "resume" || this.opts.space)) void this.run(command.name, command.arg).catch((e) => this.say(errorText(e), true));
    else this.send(text);
  }

  private send(text: string): void {
    const item = { text, done: Promise.resolve() };
    item.done = this.session.send(text).then(() => this.sent(item), (e) => {
      if (this.farewell) return;
      this.sent(item);
      this.putBack([text]);
      this.say(this.t.notSent(errorText(e)), true);
    });
    this.sending.push(item);
  }

  private sent(item: { text: string; done: Promise<void> }): void {
    this.sending = this.sending.filter((s) => s !== item);
    this.tui.requestRender();
  }

  /** Words that did not go anywhere, back in front of what was typed since. */
  private putBack(texts: string[]): void {
    const draft = this.editor.getExpandedText();
    if (texts.length) this.editor.setText([...texts, ...(draft.trim() ? [draft] : [])].join("\n"));
  }

  private async stop(): Promise<void> {
    if (this.taking) return;
    this.stopping = this.view.running;
    await this.takeBack();
  }

  /** Stop what runs, and what the agent did not read comes back; `why` says it where nobody asked for a stop. */
  private async takeBack(why?: string): Promise<void> {
    this.taking = true;
    try {
      const words = await this.session.stop();
      if (this.farewell) return;
      this.putBack(words);
      if (why && words.length) this.say(why);
    } catch (e) {
      this.stopping = false;
      this.say(this.t.notStopped(errorText(e)), true);
    } finally {
      this.taking = false;
    }
    this.tui.requestRender();
  }

  private setPermission(permission: Level): void {
    this.wanted = permission;
    void this.set({ permission }).finally(() => {
      if (this.wanted === permission) this.wanted = null;
      this.tui.requestRender();
    });
  }

  private async set(change: Parameters<CodeSession["set"]>[0]): Promise<void> {
    try {
      await this.session.set(change);
      if (this.view.running) this.say(this.t.fromNext);
    } catch (e) {
      this.say(errorText(e), true);
    }
  }

  private valuesOf(command: Command): string[] {
    if (command === "permission") return [...LEVELS];
    if (command === "effort") return ["default", ...CHAT_EFFORTS];
    return command === "model" ? this.models.map((m) => m.value) : [];
  }

  private async run(command: Command, arg: string): Promise<void> {
    const { t, session, view } = this;
    switch (command) {
      case "help":
        return this.say([
          ...COMMANDS.filter((c) => c !== "resume" || this.opts.space).map((c) => `${accent(`/${c}`)}  ${t.cmd[c]}`),
          "",
          ...t.keys(onWindows()).map(([key, does]) => `${accent(key)}  ${does}`),
        ].join("\n"));
      case "model":
        return this.pickModel(arg);
      case "permission": {
        const level = LEVELS.find((l) => l === arg.toLowerCase());
        if (arg && !level) return this.say(t.noSuch(oneLine(arg), LEVELS.join(", ")), true);
        const index = level ? LEVELS.indexOf(level) : await this.pick(t.permissionTitle, LEVELS.map((l) => ({ label: t.perm[l], description: t.permHint[l] })), LEVELS.indexOf(view.permission));
        const picked = index === null ? undefined : LEVELS[index];
        if (!picked || (picked === "full" && view.permission !== "full" && (await this.pick(t.fullTitle, [{ label: t.fullNo }, { label: t.fullYes }])) !== 1)) return;
        return this.setPermission(picked);
      }
      case "effort": {
        const all: (ChatEffort | null)[] = [null, ...CHAT_EFFORTS];
        const names = this.valuesOf("effort");
        if (arg && !names.includes(arg.toLowerCase())) return this.say(t.noSuch(oneLine(arg), names.join(", ")), true);
        const index = arg ? names.indexOf(arg.toLowerCase()) : await this.pick(t.effortTitle, all.map((e) => (e ? { label: t.effort[e] } : { label: t.effortDefault, description: t.effortDefaultHint })), all.indexOf(view.effort));
        return index === null ? undefined : this.set({ effort: all[index]! });
      }
      case "compact":
        this.say(t.compacting);
        await session.compact(arg || undefined);
        if (this.note?.text !== t.compacting) return;
        this.note = null;
        return this.view.running ? this.tui.requestRender() : this.say(t.compacted);
      case "new":
        return this.end({ code: 0, next: { fresh: true } });
      case "resume":
        return this.pickConversation();
      case "stop":
        return view.running ? this.stop() : this.say(t.notRunning);
      case "exit":
        return this.end({ code: 0 });
    }
  }

  private async pickModel(arg: string): Promise<void> {
    const { t } = this;
    const models = (this.models = await this.session.models());
    let at: number | null;
    if (arg) {
      at = models.findIndex((m) => m.value === arg);
      const like = models.flatMap((m, i) => (m.value.toLowerCase().includes(arg.toLowerCase()) ? [i] : []));
      if (at < 0 && like.length === 1) at = like[0]!;
      if (at < 0) return this.say(t.noModel(oneLine(arg)), true);
    } else {
      const rows = models.map((m) => ({ label: m.value, description: m.unavailable ? t.unavailable[m.unavailable] : m.value === this.view.model ? t.current : "" }));
      const index = await this.pick(t.modelTitle, [{ label: t.effortDefault, description: this.view.model === null ? t.current : "" }, ...rows], models.findIndex((m) => m.value === this.view.model) + 1);
      if (index === null) return;
      at = index - 1;
    }
    const model = models[at];
    if (model?.unavailable) return this.say(t.modelUnavailable(oneLine(model.value), t.unavailable[model.unavailable]), true);
    return this.set({ model: model?.value ?? null });
  }

  private async pickConversation(): Promise<void> {
    const { t, view } = this;
    const all = (await this.opts.space!.resumable()).filter((r) => r.session !== view.session || r.machine !== view.place.machine);
    if (!all.length) return this.say(t.noResumable);
    const now = Date.now();
    const index = await this.pick(t.resumeTitle, all.map((r) => ({ label: oneLine(r.title) || t.untitled, description: [t.conversation[r.state], r.machine ?? t.thisMachine, t.ago(now - r.lastActiveAt)].filter(Boolean).join(" · ") })));
    if (index !== null) return this.end({ code: 0, next: { resume: all[index]! } });
  }

  /** A list in the editor's place; the draft waits behind it. */
  private pick(title: string, rows: Row[], at = 0): Promise<number | null> {
    return new Promise((done) => this.open(new Picker(title, rows, this.t, () => this.tui.terminal.rows, (index) => {
      this.open(null);
      done(index);
    }, at)));
  }

  private open(panel: Panel | null): void {
    this.panel = panel;
    this.focus();
    this.tui.requestRender();
  }

  private showOutput(): void {
    const steps = this.view.turns.flatMap((turn) => turn.steps).filter((s) => s.kind === "tool" && s.output.trim() && toolVariant(s.name) !== "plan");
    if (!steps.length) return this.say(this.t.noOutput);
    this.open(new OutputView(steps, dirsOf(this.view.place), this.t, () => this.tui.terminal.rows, () => this.open(null)));
  }

  // Leaving.

  private letGo(): void {
    this.still();
    this.keys.begin(null);
    this.unsubscribe();
    this.session.close();
  }

  private async end(result: ScreenResult): Promise<void> {
    if (this.farewell) return;
    this.farewell = [];
    this.still();
    // Words still on their way are waited for, and printed when they did not arrive: a draft may be gone, words may not.
    if (this.sending.length && result.code === 0) await Promise.race([Promise.all(this.sending.map((s) => s.done)), Bun.sleep(SEND_GRACE_MS)]);
    // Read only now: the message waited for may have made the session.
    const { place, session, running } = (this.view = this.session.view());
    if (!result.next && session !== null) {
      // `--continue` looks for this machine's directory; a peer's conversation goes by its number.
      const command = place.machine === null ? "space --continue" : oneLine(`space --resume ${place.machine}/${session}`);
      this.farewell.push(dim((running ? this.t.goesOn : this.t.comeBack)(command)));
    }
    for (const { text } of this.sending) this.farewell.push(bad(this.t.unsent), ...clean(text).split("\n"));
    if (result.code === 0) {
      this.tui.renderNow();
      // A key still held (the second Ctrl+C) must not reach the shell.
      await this.tui.terminal.drainInput(1000);
    }
    this.release();
    this.letGo();
    this.resolve(result);
  }

  // Everything under the conversation.

  private below(width: number): string[] {
    // The cursor waits on the empty line: the library writes a blank over it when it stops.
    if (this.farewell) return [CURSOR_MARKER, ...this.farewell.flatMap((line) => wrapTextWithAnsi(line, width))];
    const { t, view } = this;
    const lines = [""];
    const said = [view.turns.at(-1)?.person, ...(view.turns.at(-1)?.steps ?? []).filter((s) => s.kind === "steer").map((s) => s.text), ...view.unread, ...view.queued];
    if (this.plan.length && !this.prompt) lines.push(...planLines(this.plan, true, t, width), "");
    lines.push(...waitingLines(view.unread, t.unread, t, width), ...waitingLines(view.queued, t.queued, t, width), ...waitingLines(this.sending.map((s) => s.text).filter((text) => !said.includes(text)), t.sending, t, width));
    if (this.note) lines.push(...this.noteLines(this.note, width));
    if (this.prompt) {
      const more = this.waiting > 1 ? [dim(`  ${t.waitingMore(this.waiting - 1)}`)] : [];
      const draft = this.keys.writing || this.editor.getText() ? this.editor.render(width) : [];
      return [...lines, ...this.prompt.ui.render(width), ...more, ...draft, ...footerLines(view, this.wanted ?? view.permission, t, this.leaveUntil > Date.now(), width)];
    }
    if (view.running) lines.push(statusLine(view, t, this.since, Date.now(), this.stopping, width));
    const choices = this.panel ? [] : this.choices();
    if (choices.length) lines.push(...(this.note ? [""] : []), ...choices.flatMap((c) => hang(this.editor.getText() === c ? accent("❯ ") : dim("- "), "  ", this.editor.getText() === c ? bold(c) : c, width, 2)), ...wrapTextWithAnsi(dim(`  ${t.choicesHint}`), width));
    return [...lines, ...(this.panel ?? this.editor).render(width), ...footerLines(view, this.wanted ?? view.permission, t, this.leaveUntil > Date.now(), width)];
  }

  private noteLines(note: { text: string; error: boolean }, width: number): string[] {
    return note.error ? hang(`${bad("✗")} `, "  ", bad(note.text), width, 2) : wrapTextWithAnsi(note.text, width);
  }
}
