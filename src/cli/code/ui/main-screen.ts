import { Editor, ProcessTerminal, type Terminal, TuiMainScreen, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { typed } from "./list.ts";
import { clean } from "./theme.ts";

/** The library's screen and editor, with what they leave to their caller: what stands in the scrollback, how wide a line is, and that nothing from outside steers the terminal. */

const CLEAR = "\x1b[2J\x1b[H";
const ERASE_SCROLLBACK = "\x1b[3J";
/** How the library begins to draw everything anew, and how it ends. */
const REDRAW = CLEAR + ERASE_SCROLLBACK;
const END = "\x1b[?2026l";

/** What the library ends each line with as it writes it, and leaves out where it keeps the line. */
const RESET = "\x1b[0m\x1b]8;;\x07";

/** `lines` come in as they are written to the terminal; `from` says which of them is the first one still to be drawn. */
type From = (lines: string[]) => number;

/**
 * The library draws all of its lines anew after a resize, or when one that scrolled away changes, and
 * erases the scrollback for that: also what stood there before `space`. Here the scrollback stays, and
 * the redraw begins at the first line that is not in it yet.
 */
function keepScrollback(terminal: Terminal, from: From): Terminal {
  let held = "";
  const flush = () => {
    const out = held.replaceAll(ERASE_SCROLLBACK, "");
    held = "";
    if (out) terminal.write(out);
  };
  const write = (data: string) => {
    held += data;
    const at = held.indexOf(REDRAW);
    if (at >= 0) {
      const end = held.indexOf(END, at);
      // A long redraw comes in several writes.
      if (end < 0) return;
      const lines = held.slice(at + REDRAW.length, end).split("\r\n");
      held = held.slice(0, at) + CLEAR + lines.slice(from(lines)).join("\r\n") + held.slice(end);
    } else if (Array.from(REDRAW, (_, i) => REDRAW.slice(0, i + 1)).some((start) => held.endsWith(start))) return;
    flush();
  };
  const stop = () => {
    flush();
    terminal.stop();
  };
  return new Proxy(terminal, {
    get(target, key) {
      if (key === "write") return write;
      if (key === "stop") return stop;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** tmux hands on a paste's line breaks and tabs as keys (Ctrl+J, Ctrl+M, Ctrl+I). */
const PASTED_KEYS: [RegExp, string][] = [[/\x1b\[106;5u/g, "\n"], [/\x1b\[109;5u/g, "\r"], [/\x1b\[105;5u/g, "\t"]];
const PASTE = /^\x1b\[200~([\s\S]*)\x1b\[201~$/;

/** A key as it came; a paste or a character without what `clean` takes out, empty when nothing is left of it. */
function cleanInput(data: string): string {
  const pasted = PASTE.exec(data)?.[1];
  if (pasted !== undefined) return `\x1b[200~${clean(PASTED_KEYS.reduce((text, [key, char]) => text.replace(key, char), pasted))}\x1b[201~`;
  const char = typed(data);
  return char === null || clean(char) === char ? data : clean(char).trim();
}

/** Columns everything can be laid out in. */
const NARROWEST = 10;

export class MainScreen extends TuiMainScreen {
  constructor(terminal: Terminal = new ProcessTerminal()) {
    let from: From = () => 0;
    super(keepScrollback(terminal, (lines) => from(lines)));
    from = (lines) => this.firstToDraw(lines);
    this.addInputListener((data) => {
      const cleaned = cleanInput(data);
      return cleaned ? { data: cleaned } : { consume: true };
    });
  }

  /** The first line on the screen until now, or an earlier one that is another by now; and never less than fills the screen. */
  private firstToDraw(lines: string[]): number {
    const { previousLines, previousWidth, previousViewportTop } = this.captureRenderState();
    // In another width every line is another, and the terminal has wrapped the old ones itself.
    const changed = previousWidth === this.terminal.columns ? lines.findIndex((line, i) => line !== `${previousLines[i]}${RESET}`) : -1;
    return Math.max(0, Math.min(previousViewportTop, lines.length - this.terminal.rows, changed < 0 ? lines.length : changed));
  }

  /** The library ends the program over a line that is too wide, and its editor cannot wrap a wide character into one column: what has no room is cut off here. */
  override render(width: number): readonly string[] {
    return super.render(Math.max(width, NARROWEST)).map((line) => (line.length * 2 > width && visibleWidth(line) > width ? truncateToWidth(line, width, "") : line));
  }
}

/** The editor. What the program puts in it may be an agent's words, or come from another machine, and is drawn as it is. */
export class Draft extends Editor {
  override setText(text: string): void {
    super.setText(clean(text));
  }

  override addToHistory(text: string): void {
    super.addToHistory(clean(text));
  }

  override insertTextAtCursor(text: string): void {
    super.insertTextAtCursor(clean(text));
  }
}
