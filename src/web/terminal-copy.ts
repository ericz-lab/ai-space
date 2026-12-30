import type { Terminal } from "@xterm/xterm";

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
