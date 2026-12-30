import type { Terminal } from "@xterm/xterm";
import { copyText } from "./copy-text.ts";

/**
 * Copies a program makes: tmux, vim or an agent's CLI on another computer puts text on the clipboard of
 * the person's own with OSC 52 (`ESC ] 52 ; <which> ; <base64> BEL`). Writing only: a program that asks
 * what the clipboard holds gets no answer, or anything printed in a terminal could read it.
 */

/** The text of an OSC 52 sequence's data; null for a question, for "empty the clipboard", for X11's selection alone and for no base64. */
export function copiedText(data: string): string | null {
  const [, which, payload] = /^([^;]*);(.+)$/s.exec(data) ?? [];
  if (which === undefined || payload === undefined || payload === "?") return null;
  if (which && !/[cs]/.test(which)) return null;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(payload), (ch) => ch.charCodeAt(0))) || null;
  } catch {
    return null;
  }
}

/** The clipboard, for a page that was not just clicked: some browsers refuse that, and a plain-http page has none. */
async function writeAlone(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Take a terminal's copies. `ask` is called with the text the browser wants a click for, with null once a newer copy went through. */
export function takeCopies(term: Pick<Terminal, "parser">, ask: (text: string | null) => void, write: (text: string) => Promise<boolean> = writeAlone): void {
  let latest = 0;
  term.parser.registerOscHandler(52, (data) => {
    const text = copiedText(data);
    if (text === null) return true;
    const mine = ++latest;
    void write(text).then((ok) => {
      if (mine === latest) ask(ok ? null : text);
    });
    return true;
  });
}

const KEY_C = 67;
const KEY_V = 86;
/** How long after Ctrl+V the browser's paste event is taken for that key's. */
const PASTE_MS = 1000;

/** On a Mac ⌘C and ⌘V are the clipboard's keys and Ctrl belongs to the shell; an iPhone's or iPad's keyboard is the same. */
const isApple = () => /^(Mac|iP)/.test(navigator.platform);

/**
 * Ctrl+C and Ctrl+V as the terminals of Windows and Linux have them: Ctrl+C copies what is selected
 * and takes the selection away, and interrupts when nothing is; Ctrl+V pastes. The paste is the
 * browser's own (xterm takes its `paste` event, bracketed when the program asked for that), which needs
 * no permission to read the clipboard and works over plain http. A clipboard without text (a picture)
 * still gives the program its ^V: an agent's CLI on this computer reads the picture itself.
 * `ask` is called with a text the browser would not take without a click.
 */
export function takeClipboardKeys(term: Pick<Terminal, "attachCustomKeyEventHandler" | "hasSelection" | "getSelection" | "clearSelection" | "input">, ask: (text: string) => void, apple = isApple(), copy: (text: string) => Promise<boolean> = copyText): void {
  if (apple) return;
  let copied = false;
  let forget = () => {};
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown" || !e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return true;
    if (e.keyCode === KEY_C) {
      // Held down, the key that copied does not go on to interrupt.
      if (e.repeat && copied) return e.preventDefault(), false;
      copied = term.hasSelection();
      if (!copied) return true;
      e.preventDefault();
      const text = term.getSelection();
      term.clearSelection();
      void copy(text).then((ok) => ok || ask(text));
      return false;
    }
    if (e.keyCode === KEY_V) {
      forget();
      const box = e.target;
      const onPaste = (p: Event) => {
        forget();
        if ((p as ClipboardEvent).clipboardData?.getData("text/plain")) return;
        p.preventDefault();
        p.stopImmediatePropagation();
        term.input("\x16");
      };
      const timer = setTimeout(() => forget(), PASTE_MS);
      forget = () => {
        clearTimeout(timer);
        box?.removeEventListener("paste", onPaste, true);
      };
      box?.addEventListener("paste", onPaste, true);
      return false;
    }
    return true;
  });
}
