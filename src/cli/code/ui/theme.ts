import { type EditorTheme, getKeybindings, KeybindingsManager, type MarkdownTheme, replaceControlCharacters, setKeybindings, stripTerminalSequences, TUI_KEYBINDINGS, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/**
 * How the terminal chat looks: the terminal's own sixteen colours, so a light and a dark palette both
 * stay readable, and none with `NO_COLOR` (https://no-color.org). A state is never told by colour alone.
 */

const sgr = (open: number, close: number, colour = true) => (text: string): string =>
  !text || (colour && process.env.NO_COLOR) ? text : `\x1b[${open}m${text}\x1b[${close}m`;

export const bold = sgr(1, 22, false);
export const dim = sgr(2, 22, false);
const italic = sgr(3, 23, false);
const underline = sgr(4, 24, false);
const strike = sgr(9, 29, false);
export const accent = sgr(36, 39);
export const good = sgr(32, 39);
export const bad = sgr(31, 39);
export const warn = sgr(33, 39);

export const editorTheme: EditorTheme = {
  borderColor: dim,
  selectList: { selectedPrefix: accent, selectedText: accent, description: dim, scrollInfo: dim, noMatch: dim },
};

export const markdownTheme: MarkdownTheme = {
  heading: bold, link: accent, linkUrl: dim, code: accent, codeBlock: (text) => text, codeBlockBorder: dim, quote: italic, quoteBorder: dim, hr: dim, listBullet: accent,
  bold, italic, strikethrough: strike, underline,
  // A link's words are the agent's: the address it really opens is always printed after them.
  showLinkUrls: true,
};

/** Characters that turn the reading order around: text drawn with them can read as something else. */
const REORDERING = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Text that did not come from this program (an agent's, a tool's, a file name), safe to draw: without
 * terminal control sequences, so it can move no cursor and paint nothing outside its own lines.
 */
export const clean = (text: string): string =>
  stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(REORDERING, "").split("\n").map(replaceControlCharacters).join("\n");

export const oneLine = (text: string): string => clean(text).replace(/\s+/g, " ").trim();

/** `text` wrapped to `width` with `first` before its first line and `rest` (as wide) before the others. */
export const hang = (first: string, rest: string, text: string, width: number, room: number): string[] =>
  wrapTextWithAnsi(text, Math.max(1, width - room)).map((line, i) => (i ? rest : first) + line);

/** Alt+Enter is a new line too: over a keyboard protocol it arrives as a key of its own. */
export const bindKeys = (): void => {
  if (!getKeybindings().getKeys("tui.input.newLine").includes("alt+enter")) setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.input.newLine": ["shift+enter", "alt+enter", "ctrl+j"] }));
};

export const errorText = (e: unknown): string => oneLine(e instanceof Error ? e.message : String(e));
