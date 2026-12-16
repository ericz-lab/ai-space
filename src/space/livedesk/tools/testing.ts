/** A fake `DeskHost` and `ToolContext` for the tools' tests (not the shared fake_host.ts). */
import type { ActionEvent, AxAction, AxFocused, AxSnapshot, AxSnapshotOptions, DeskHost, DeskInput, NoteEvent, ToolContext } from "../types.ts";

export class FakeHost implements DeskHost {
  width = 1000;
  height = 800;
  input = true;
  ax = true;
  sent: DeskInput[] = [];
  front: { app: string; bundle?: string; window?: string } = { app: "TextEdit", bundle: "com.apple.TextEdit" };
  frontFails = false;
  snap: AxSnapshot | ((o?: AxSnapshotOptions) => AxSnapshot) = { id: "s1", app: "TextEdit", complete: true, refCount: 0, tree: { role: "AXWindow" } };
  snapCalls: AxSnapshotOptions[] = [];
  acts: { ref: string; action: AxAction; value?: string }[] = [];
  actError: Error | null = null;
  /** What `axFocused` answers, or the error it throws. */
  focused: AxFocused | null | Error = null;
  focusedCalls = 0;
  /** Called after each `send`, e.g. to abort mid-run. */
  onSend?: (i: DeskInput, n: number) => void;

  onFrame() {}
  onUserInput() {}
  async screenshot() {
    return { jpeg: new Uint8Array(), width: this.width, height: this.height };
  }
  send(i: DeskInput) {
    this.sent.push(i);
    this.onSend?.(i, this.sent.length);
  }
  async frontmostApp() {
    if (this.frontFails) throw new Error("helper gone");
    return this.front;
  }
  async axSnapshot(o?: AxSnapshotOptions) {
    this.snapCalls.push(o ?? {});
    return typeof this.snap === "function" ? this.snap(o) : this.snap;
  }
  async axAct(ref: string, action: AxAction, value?: string) {
    if (this.actError) throw this.actError;
    this.acts.push({ ref, action, ...(value !== undefined ? { value } : {}) });
  }
  async axFocused() {
    this.focusedCalls++;
    if (this.focused instanceof Error) throw this.focused;
    return this.focused;
  }
  close() {}
}

export class FakeCtx implements ToolContext {
  controller = new AbortController();
  signal = this.controller.signal;
  shown: Omit<ActionEvent, "type" | "id">[] = [];
  notes: Omit<NoteEvent, "type">[] = [];
  cleared = 0;
  screenshots = 0;
  logs: string[] = [];
  answer = true;
  questions: string[] = [];
  constructor(public host: FakeHost = new FakeHost()) {}
  show(a: Omit<ActionEvent, "type" | "id">) {
    this.shown.push(a);
  }
  note(n: Omit<NoteEvent, "type">) {
    this.notes.push(n);
  }
  clearNotes() {
    this.cleared++;
  }
  async confirm(q: string) {
    this.questions.push(q);
    return this.answer;
  }
  wantScreenshot() {
    this.screenshots++;
  }
  log(line: string) {
    this.logs.push(line);
  }
}
