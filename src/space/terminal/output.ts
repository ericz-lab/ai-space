/**
 * The recent output of one terminal session, in memory only: what a socket that takes the session up
 * again, or one that fell behind, is given (docs/terminal.md#taking-a-session-up-again).
 *
 * Output is counted in bytes from the start of the shell; a viewer that says how far it read gets what
 * it missed, and one that is further back than what is kept gets the recent part from a clean start:
 * a reset, the screen modes that were on there (`ScreenModes`), then the bytes.
 */

const ESC = 0x1b;
/** Modes a terminal starts with switched on. */
const ON_AT_START = new Set([7, 25]);
/** Synchronized output (2026): a block that was cut must not leave the screen frozen. */
const NOT_KEPT = new Set([2026]);

/**
 * Follows a terminal's output far enough to say which DEC private modes are on (the alternate screen, the
 * cursor keys' mode, mouse reports, bracketed paste …) and whether a byte starts something of its own, so
 * output cut in the middle can start there. It draws nothing and keeps no screen.
 */
export class ScreenModes {
  private state: "ground" | "esc" | "csi" | "string" | "string-esc" = "ground";
  private params = "";
  private readonly modes = new Map<number, boolean>();
  private keypad = false;

  copy(): ScreenModes {
    const c = new ScreenModes();
    c.state = this.state;
    c.params = this.params;
    for (const [k, v] of this.modes) c.modes.set(k, v);
    c.keypad = this.keypad;
    return c;
  }

  /** Whether output may start at `next`: not inside an escape sequence, nor inside a character. */
  startsAt(next: number): boolean {
    return this.state === "ground" && (next & 0xc0) !== 0x80;
  }

  feed(data: Uint8Array, from = 0, to = data.length): void {
    for (let i = from; i < to; i++) {
      if (this.state === "ground") {
        // Plain text is most of any output: skip to the next escape.
        i = data.indexOf(ESC, i);
        if (i < 0 || i >= to) return;
        this.state = "esc";
        continue;
      }
      const b = data[i]!;
      if (this.state === "esc") this.afterEsc(b);
      else if (this.state === "csi") {
        if (b >= 0x40 && b <= 0x7e) {
          this.csi(b);
          this.state = "ground";
        } else if (b === ESC) this.state = "esc";
        else if (this.params.length < 64) this.params += String.fromCharCode(b);
      } else if (this.state === "string") {
        if (b === 0x07) this.state = "ground";
        else if (b === ESC) this.state = "string-esc";
      } else if (b === 0x5c) this.state = "ground"; // ESC \ ends a string
      else this.afterEsc(b);
    }
  }

  private afterEsc(b: number): void {
    this.state = "ground";
    if (b === 0x5b) {
      this.state = "csi";
      this.params = "";
    } else if (b === 0x5d || b === 0x50 || b === 0x58 || b === 0x5e || b === 0x5f) this.state = "string"; // OSC, DCS, SOS, PM, APC
    else if (b >= 0x20 && b <= 0x2f) this.state = "esc"; // an intermediate byte: the sequence goes on
    else if (b === ESC) this.state = "esc";
    else if (b === 0x3d) this.keypad = true;
    else if (b === 0x3e) this.keypad = false;
    else if (b === 0x63) this.clear();
  }

  private csi(final: number): void {
    if (final === 0x70 && this.params === "!") return this.clear();
    if ((final !== 0x68 && final !== 0x6c) || !this.params.startsWith("?")) return;
    for (const p of this.params.slice(1).split(";")) {
      const n = Number(p);
      if (p && Number.isInteger(n) && !NOT_KEPT.has(n)) this.modes.set(n, final === 0x68);
    }
  }

  private clear(): void {
    this.modes.clear();
    this.keypad = false;
  }

  /** Whether the program is told when the terminal gets or loses the focus. */
  get focus(): boolean {
    return this.modes.get(FOCUS) === true;
  }

  /** What puts a freshly reset terminal into these modes; the alternate screen first. */
  sequence(focus = this.focus): string {
    const changed = [...this.modes].filter(([n, on]) => (n !== FOCUS || focus) && on !== ON_AT_START.has(n)).sort(([a], [b]) => Number(isScreen(b)) - Number(isScreen(a)) || a - b);
    return changed.map(([n, on]) => `\x1b[?${n}${on ? "h" : "l"}`).join("") + (this.keypad ? "\x1b=" : "");
  }
}

const isScreen = (mode: number) => mode === 47 || mode === 1047 || mode === 1049;

/** Focus reports (1004). A terminal answers the switch itself, with the focus as it is. */
const FOCUS = 1004;
const BLANK = "\0";
/**
 * What a terminal answers, or does outside its screen, when it is written to it: device attributes, status
 * and cursor position, mode and version queries, the size of the window, colours, settings (DECRQSS) and
 * capabilities (XTGETTCAP) asked for, and OSC 52, which puts text on the clipboard.
 */
const ACTS = new RegExp(
  [
    String.raw`\x1b\[[?>=]?[\d;]*c`,
    String.raw`\x1bZ`,
    String.raw`\x1b\[\??[\d;]*n`,
    String.raw`\x1b\[\??[\d;]*\$p`,
    String.raw`\x1b\[>[\d;]*q`,
    String.raw`\x1b\[\?u`,
    String.raw`\x1b\[(?:1[134589]|2[01])(?:;\d*)*t`,
    String.raw`\x1b\](?:4|5|1\d);(?:[^\x07\x1b]*;)?\?(?:;[^\x07\x1b]*)?(?:\x07|\x1b\\)`,
    String.raw`\x1b\]52;[^\x07\x1b]*(?:\x07|\x1b\\)`,
    String.raw`\x1bP[$+]q[^\x07\x1b]*\x1b\\`,
  ].join("|"),
  "g",
);
const FOCUS_SWITCH = /(\x1b\[\?(?:\d*;)*)1004(?=(?:;\d*)*([hl]))/g;

/**
 * Old output for a terminal that shows it anew. It was acted on when it was new: a second answer to a
 * question would be typed into whatever has the shell now, and an old copy would replace what the
 * clipboard holds. Those sequences become as many NULs, which a terminal ignores, so every offset stays
 * right. Of the switches of focus reports only the last stays, when they are on at the end (`focus`).
 */
export function spent(bytes: Uint8Array, focus: boolean): Uint8Array {
  let text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const switches = focus ? [...text.matchAll(FOCUS_SWITCH)] : [];
  const last = switches.at(-1)?.index;
  text = text.replace(FOCUS_SWITCH, (all, before: string, _set: string, at: number) => (at === last ? all : `${before}0000`)).replace(ACTS, (all) => BLANK.repeat(all.length));
  return Buffer.from(text, "latin1");
}

/** How far into the kept output a clean start looks for the beginning of a line. */
const LINE_SEARCH = 4096;
/** An echo is a chunk of a byte or two: that many are joined into one. */
const MAX_CHUNKS = 1024;

export class RecentOutput {
  private chunks: Uint8Array[] = [];
  private size = 0;
  /** The modes at the first kept byte. */
  private readonly before = new ScreenModes();
  /** Bytes of output so far; the offset of the next one. */
  end = 0;

  constructor(private readonly max: number) {}

  /** The offset of the first kept byte. */
  get start(): number {
    return this.end - this.size;
  }

  push(chunk: Uint8Array): void {
    this.chunks.push(chunk.slice());
    this.size += chunk.length;
    this.end += chunk.length;
    let gone = 0;
    while (this.size > this.max) {
      const first = this.chunks[gone]!;
      const over = this.size - this.max;
      if (first.length > over) {
        this.before.feed(first, 0, over);
        this.chunks[gone] = first.subarray(over);
        this.size -= over;
        break;
      }
      this.before.feed(first);
      this.size -= first.length;
      gone++;
    }
    if (gone) this.chunks.splice(0, gone);
    if (this.chunks.length > MAX_CHUNKS) this.all();
  }

  /** The output from `offset` on; undefined when part of it is no longer kept, or it was never written. */
  since(offset: number): Uint8Array | undefined {
    if (!Number.isSafeInteger(offset) || offset < this.start || offset > this.end) return undefined;
    return this.all().subarray(offset - this.start);
  }

  /** All that is kept, from a place a reset terminal can start at: `modes` first, then `bytes`, whose first is output byte `offset`, with nothing in them a terminal would act on again (`spent`). */
  recent(): { offset: number; modes: string; bytes: Uint8Array } {
    const all = this.all();
    const modes = this.before.copy();
    let at = 0;
    if (this.start > 0) {
      while (at < all.length && !modes.startsAt(all[at]!)) modes.feed(all, at, ++at);
      const line = all.subarray(at, at + LINE_SEARCH).indexOf(0x0a);
      if (line >= 0) {
        const ahead = modes.copy();
        ahead.feed(all, at, at + line + 1);
        if (ahead.startsAt(0x20)) {
          modes.feed(all, at, at + line + 1);
          at += line + 1;
        }
      }
    }
    const atEnd = modes.copy();
    atEnd.feed(all, at);
    return { offset: this.start + at, modes: modes.sequence(modes.focus && atEnd.focus), bytes: spent(all.subarray(at), atEnd.focus) };
  }

  private all(): Uint8Array {
    if (this.chunks.length > 1) {
      const one = new Uint8Array(this.size);
      let at = 0;
      for (const c of this.chunks) {
        one.set(c, at);
        at += c.length;
      }
      this.chunks = [one];
    }
    return this.chunks[0] ?? new Uint8Array();
  }
}
