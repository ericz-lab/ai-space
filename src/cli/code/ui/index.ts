import { ProcessTerminal, type Terminal, TuiMainScreen } from "@earendil-works/pi-tui";
import type { CodeSession } from "../types.ts";
import { Picker, type Row } from "./list.ts";
import { CodeScreen, type ScreenOptions, type ScreenResult } from "./screen.ts";
import { stringsOf } from "./strings.ts";
import { holdTerminal } from "./terminal.ts";
import { bindKeys } from "./theme.ts";

/**
 * The screen of `space` in a terminal (docs/cli.md#space-in-a-terminal). Loaded only when it is drawn:
 * nothing outside this directory imports the terminal library.
 */

/**
 * Draws a conversation until the person leaves it, and closes the session then. `next`: open another
 * one instead of exiting. The terminal is given back in every case, before the promise settles.
 */
export const runCodeScreen = (session: CodeSession, opts: ScreenOptions): Promise<ScreenResult> => new Promise((resolve, reject) => new CodeScreen(session, opts, resolve, reject).start());

/** A list on its own, before there is a conversation; null when the person picked nothing. It leaves no trace on the screen. */
export function pickOne(items: Row[], opts: { title: string; lang: "en" | "zh"; terminal?: Terminal }): Promise<number | null> {
  return new Promise((resolve, reject) => {
    bindKeys();
    const tui = new TuiMainScreen(opts.terminal ?? new ProcessTerminal());
    const picker = new Picker(opts.title, items, stringsOf(opts.lang), () => tui.terminal.rows, (index) => {
      tui.removeChild(picker);
      tui.renderNow();
      void tui.terminal.drainInput(1000).then(() => {
        release();
        resolve(index);
      });
    });
    const release = holdTerminal(tui, () => resolve(null), reject);
    tui.addChild(picker);
    tui.setFocus(picker);
    tui.start();
  });
}
