/** The system's dialog for src/main/leave.ts, and what a driven run has in its place. */
import { app, type BrowserWindow, dialog, type MessageBoxOptions } from "electron";
import type { Lang } from "../shared/i18n.ts";
import { leaveWords } from "../shared/leave.ts";
import { Leave } from "./leave.ts";

/** What a run nobody sees would have asked, and the answer it gets. */
export const leaveAsked: { asked: string[][]; leave: boolean } = { asked: [], leave: true };

export function leaveDialog(o: { lang: () => Lang; quiet: boolean; log: (line: string) => void }): Leave<BrowserWindow> {
  const box = (names: string[]): MessageBoxOptions => {
    const w = leaveWords(o.lang(), names);
    // Enter and Escape both keep the page.
    return { type: "warning", message: w.message, detail: w.detail, buttons: [w.leave, w.stay], defaultId: 1, cancelId: 1, noLink: true };
  };
  /** The window to stand over, when it can be seen; without one the dialog stands alone, in front. */
  const seen = (w: BrowserWindow | null) => {
    if (w && !w.isDestroyed() && w.isVisible() && !w.isMinimized()) return w;
    app.focus({ steal: true });
    return null;
  };
  const stand = (names: string[]) => {
    leaveAsked.asked.push(names);
    return leaveAsked.leave;
  };
  return new Leave({
    log: o.log,
    ask: async (names, over) => {
      if (o.quiet) return stand(names);
      const w = seen(over);
      return (await (w ? dialog.showMessageBox(w, box(names)) : dialog.showMessageBox(box(names)))).response === 0;
    },
    askNow: (names, over) => {
      if (o.quiet) return stand(names);
      const w = seen(over);
      return (w ? dialog.showMessageBoxSync(w, box(names)) : dialog.showMessageBoxSync(box(names))) === 0;
    },
  });
}
