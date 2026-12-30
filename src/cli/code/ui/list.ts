import { type Component, type Focusable, decodePrintableKey, getKeybindings, Input, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Strings } from "./strings.ts";
import { accent, bold, clean, dim, hang, oneLine } from "./theme.ts";

/** The lists a person picks from: an approval's answers, a question's options, the pickers. */

export type Row = { label: string; description?: string };
/** What a pressed key picked: a row's index, `cancel`, or nothing yet. */
export type Pick = number | "cancel" | null;

/** A character typed, or null for any other key. */
export const typed = (data: string): string | null => decodePrintableKey(data) ?? (data.length > 0 && !/[\x00-\x1f\x7f]/.test(data) ? data : null);

/** Rows drawn in full, with a number each: few of them, and each worth reading. What a number does is said in keys.ts. */
export class Choices {
  at = 0;
  /** With several to choose: the marked rows. */
  readonly marked = new Set<number>();

  constructor(readonly rows: Row[], readonly many = false) {}

  key(data: string): Pick {
    const kb = getKeybindings();
    if (kb.matches(data, "tui.select.cancel")) return "cancel";
    if (kb.matches(data, "tui.select.confirm")) return this.at;
    if (kb.matches(data, "tui.select.up")) this.at = (this.at + this.rows.length - 1) % this.rows.length;
    if (kb.matches(data, "tui.select.down")) this.at = (this.at + 1) % this.rows.length;
    if (this.many && typed(data) === " " && !this.marked.delete(this.at)) this.marked.add(this.at);
    return null;
  }

  /** `active`: the next key is this list's; without it no row is marked as the one Enter takes. */
  render(width: number, active: boolean): string[] {
    return this.rows.flatMap((row, i) => {
      const here = active && i === this.at;
      const head = `${here ? "❯" : " "} ${i + 1}. ${this.many ? (this.marked.has(i) ? "[x] " : "[ ] ") : ""}`;
      const pad = " ".repeat(head.length);
      const label = oneLine(row.label);
      return [
        ...hang(here ? accent(head) : head, pad, here ? accent(bold(label)) : label, width, head.length),
        ...(row.description ? hang(pad, pad, dim(oneLine(row.description)), width, head.length) : []),
      ];
    });
  }
}

/** A titled list of any length, one or two lines a row, narrowed by typing when it is long. */
export class Picker implements Component, Focusable {
  focused = false;
  private at: number;
  private filter = "";

  constructor(private readonly title: string, private readonly rows: Row[], private readonly t: Strings, private readonly height: () => number, private readonly done: (index: number | null) => void, at = 0) {
    this.at = Math.max(0, at);
  }

  private get long(): boolean {
    return this.rows.length > 6;
  }

  /** The indexes of the rows the filter leaves. */
  private shown(): number[] {
    const words = this.filter.toLowerCase().split(/\s+/).filter(Boolean);
    return this.rows.flatMap((row, i) => {
      const text = `${row.label} ${row.description ?? ""}`.toLowerCase();
      return words.every((w) => text.includes(w)) ? [i] : [];
    });
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    const shown = this.shown();
    const step = (by: number) => (this.at = Math.max(0, Math.min(shown.length - 1, this.at + by)));
    if (kb.matches(data, "tui.select.cancel")) return this.done(null);
    if (kb.matches(data, "tui.select.confirm")) {
      const index = shown[this.at];
      if (index !== undefined) this.done(index);
      return;
    }
    if (kb.matches(data, "tui.select.up")) this.at = this.at ? this.at - 1 : Math.max(0, shown.length - 1);
    else if (kb.matches(data, "tui.select.down")) this.at = this.at + 1 < shown.length ? this.at + 1 : 0;
    else if (kb.matches(data, "tui.select.pageUp")) step(-5);
    else if (kb.matches(data, "tui.select.pageDown")) step(5);
    else if (this.long) {
      const key = typed(data);
      if (kb.matches(data, "tui.editor.deleteCharBackward")) this.filter = [...this.filter].slice(0, -1).join("");
      else if (key) this.filter += key;
      else return;
      this.at = 0;
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const { t } = this;
    const shown = this.shown();
    const narrow = width < 60;
    const each = narrow && this.rows.some((r) => r.description) ? 2 : 1;
    const head = [...wrapTextWithAnsi(bold(clean(this.title)), width), ...(this.filter ? [truncateToWidth(t.pair(dim(t.filter), oneLine(this.filter)), width, "…")] : [])];
    const fit = Math.max(3, Math.min(10, Math.floor((this.height() - head.length - 5) / each)));
    const from = Math.max(0, Math.min(this.at - Math.floor(fit / 2), shown.length - fit));
    const window = shown.slice(from, from + fit);
    const labels = window.map((i) => oneLine(this.rows[i]!.label));
    const column = Math.min(Math.floor(width / 2), Math.max(0, ...labels.map(visibleWidth)));
    const rows = window.flatMap((i, k) => {
      const here = from + k === this.at;
      const description = oneLine(this.rows[i]!.description ?? "");
      const label = truncateToWidth(labels[k]!, narrow || !description ? width - 2 : column, "…");
      const line = `${here ? accent("❯") : " "} ${here ? accent(bold(label)) : label}`;
      if (narrow) return [line, ...(description ? [truncateToWidth(`  ${dim(description)}`, width, "…")] : [])];
      return [truncateToWidth(description ? `${line}${" ".repeat(column - visibleWidth(label) + 2)}${dim(description)}` : line, width, "…")];
    });
    if (!shown.length) rows.push(dim(`  ${t.nothingFits}`));
    const place = shown.length > fit ? ` (${this.at + 1}/${shown.length})` : "";
    return [...head, ...rows, truncateToWidth(dim(`  ${this.long ? t.listKeys : t.shortListKeys}${place}`), width, "…")];
  }
}

/** One line to type an answer in, drawn behind the mark a list's row has. */
export class AnswerLine {
  private readonly input = new Input({ prompt: "❯ " });

  set focused(on: boolean) {
    this.input.focused = on;
  }

  /** The words once they are sent, `cancel`, or nothing yet; an empty line is not sent. */
  key(data: string): { text: string } | "cancel" | null {
    let result: { text: string } | "cancel" | null = null;
    this.input.onSubmit = (value) => (result = value.trim() ? { text: value.trim() } : null);
    this.input.onEscape = () => (result = "cancel");
    this.input.handleInput(data);
    return result;
  }

  render(width: number): string[] {
    return this.input.render(width);
  }
}
