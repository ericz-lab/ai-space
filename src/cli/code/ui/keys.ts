import { type Editor, getKeybindings, isKeyRepeat } from "@earendil-works/pi-tui";
import type { Prompt } from "./approval.ts";
import { typed } from "./list.ts";

/**
 * How long the keyboard must rest before a key can answer a prompt: one meant for the editor a moment
 * earlier must never approve anything.
 */
export const QUIET_MS = 500;

/**
 * Whose a key is while a prompt is up. A person who does not look at it goes on writing, and their words
 * hold digits and end with Enter. So a character the prompt has no use for, and any paste, means they
 * write: from then on every key goes to the draft, until the keyboard has rested and an arrow or Esc turns
 * back to the prompt. A digit may be the first letter of such words, so it answers only once it stayed alone.
 */
export class PromptKeys {
  /** The last words went to the draft, and the person has not turned to a prompt since. */
  writing = false;
  private prompt: Prompt | null = null;
  private quietUntil = 0;
  /** A digit that has not stayed alone long enough yet, and the row it moved away from. */
  private held: { digit: string; from: number; timer: ReturnType<typeof setTimeout> } | null = null;

  constructor(private readonly editor: Editor, private readonly changed: () => void) {}

  begin(prompt: Prompt | null): void {
    this.letGo();
    this.prompt = prompt;
    if (!prompt) return;
    this.rest();
    this.writing &&= this.editor.getText().trim() !== "";
    if (this.editor.isShowingAutocomplete()) this.editor.handleInput("\x1b");
  }

  /** `busy`: the prompt was answered already, and the answer is on its way. */
  key(data: string, busy: boolean): void {
    const { prompt, editor } = this;
    if (!prompt) return;
    const kb = getKeybindings();
    const enter = kb.matches(data, "tui.select.confirm");
    const back = kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down") || kb.matches(data, "tui.select.cancel");
    const char = typed(data);
    const words = char !== null || data.includes("\x1b[200~");
    const rested = Date.now() >= this.quietUntil;
    if (this.writing) {
      if (back && rested) this.writing = false;
      else {
        if (enter) editor.insertTextAtCursor("\n");
        else if (!back && data !== "\t") this.write(data);
        this.rest();
      }
      return;
    }
    if (words && (busy || !rested)) return this.write(data);
    if (!rested) return this.rest();
    if (busy || (enter && isKeyRepeat(data))) return;
    const { choices } = prompt;
    if (choices) {
      const held = this.letGo();
      if (held && (words || enter)) {
        choices.at = held.from;
        this.write(held.digit);
        return this.key(data, busy);
      }
      if (char && /^[1-9]$/.test(char) && Number(char) <= choices.rows.length) {
        this.held = { digit: char, from: choices.at, timer: setTimeout(() => this.alone(), QUIET_MS) };
        choices.at = Number(char) - 1;
        return;
      }
      if (words && !(char === " " && choices.many)) return this.write(data);
    }
    this.pass(data);
  }

  /** The digit stayed alone: it was meant for the prompt. */
  private alone(): void {
    this.held = null;
    this.pass(this.prompt?.choices?.many ? " " : "\r");
    this.changed();
  }

  private pass(data: string): void {
    const { prompt } = this;
    const part = prompt?.part;
    prompt?.handleInput?.(data);
    // The next question has not been read yet.
    if (prompt?.part !== part) this.rest();
  }

  private write(data: string): void {
    this.writing = true;
    const char = typed(data);
    // Put in as it is: a list of commands or files would take the next Enter for itself.
    if (char === null) this.editor.handleInput(data);
    else this.editor.insertTextAtCursor(char);
    this.rest();
  }

  private rest(): void {
    this.quietUntil = Date.now() + QUIET_MS;
  }

  private letGo(): { digit: string; from: number } | null {
    const { held } = this;
    clearTimeout(held?.timer);
    this.held = null;
    return held;
  }
}
