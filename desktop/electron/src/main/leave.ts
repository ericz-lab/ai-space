/**
 * "Leave without saving?" (docs/electron-desktop.md#pages-with-unsaved-changes). A page that would lose
 * something objects to being left (`beforeunload`), and Electron has no dialog for it: unhandled, a
 * navigation is dropped without a word and a view is closed without the page being asked.
 *
 * Two ways in, for what each can know:
 * - a close, or a quit (`may`): the pages concerned are asked first, all at once and with nothing closed
 *   yet, so one dialog names every page that objects and Stay leaves each as it is;
 * - a navigation (`now`): the page has objected already (`will-prevent-unload`), and its answer is due
 *   before the event returns, so that dialog holds the main process.
 *
 * No Electron here: the dialogs are the caller's (src/main/leave-dialog.ts).
 */

/** A page that may be left: its name for the person, and its frames (none for a page that cannot answer). */
export type LeavePage = { name: string; frames: () => { executeJavaScript(code: string): Promise<unknown> }[] };

/** A page that has not answered by then hangs: it is closed as one with nothing to save, or it could never be. */
export const ANSWER_MS = 1500;

/**
 * Whether a frame objects to being left, found as Chromium does and without leaving: a `beforeunload`
 * the page may cancel or answer with text, which counts only once the person has done something in it.
 */
export const OBJECTS_SCRIPT = `(() => { if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return false; const e = document.createEvent("BeforeUnloadEvent"); e.initEvent("beforeunload", false, true); window.dispatchEvent(e); return e.defaultPrevented || !!e.returnValue; })()`;

/** The pages that object, in the order given. */
export async function objecting(pages: LeavePage[], ms = ANSWER_MS, silent: (page: LeavePage) => void = () => {}): Promise<LeavePage[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), ms);
  });
  const asks = async (p: LeavePage) => {
    try {
      const said = await Promise.all(p.frames().map((f) => Promise.race([f.executeJavaScript(OBJECTS_SCRIPT).catch(() => false), late])));
      if (said.includes(null) && !said.includes(true)) silent(p);
      return said.includes(true);
    } catch {
      // Gone while it was asked.
      return false;
    }
  };
  const said = await Promise.all(pages.map(asks));
  clearTimeout(timer);
  return pages.filter((_, i) => said[i]);
}

export type LeaveOptions<W> = {
  /** The dialog, over that window when one is given: true to leave. */
  ask: (names: string[], over: W | null) => Promise<boolean>;
  /** The same, answered before it returns. */
  askNow: (names: string[], over: W | null) => boolean;
  log: (line: string) => void;
  answerMs?: number;
};

export class Leave<W> {
  private last: Promise<unknown> = Promise.resolve();
  private readonly open = new Map<unknown, Promise<boolean>>();

  constructor(private readonly o: LeaveOptions<W>) {}

  /**
   * Whether what is being closed (`what`: a tab, a window, the client) may go: true at once when none of
   * its pages object. One question at a time: a second press on the same thing shares the first one's
   * answer, anything else waits for it and then looks at the pages still there.
   */
  may(what: unknown, pages: () => LeavePage[], over: () => W | null): Promise<boolean> {
    const under = this.open.get(what);
    if (under) return under;
    const answer = this.last.then(() => this.question(pages, over)).finally(() => this.open.delete(what));
    this.last = answer;
    this.open.set(what, answer);
    return answer;
  }

  /** A page objected to a navigation: whether it goes on. */
  now(name: string, over: W | null): boolean {
    const leave = this.o.askNow([name], over);
    this.o.log(`leave: a page objected; ${leave ? "left" : "stayed"}`);
    return leave;
  }

  private async question(pages: () => LeavePage[], over: () => W | null): Promise<boolean> {
    try {
      const names = (await objecting(pages(), this.o.answerMs, () => this.o.log("leave: a page did not answer; closed unasked"))).map((p) => p.name);
      if (!names.length) return true;
      this.o.log(`leave: ${names.length} page(s) object; asking`);
      const leave = await this.o.ask(names, over());
      this.o.log(`leave: ${leave ? "left" : "stayed"}`);
      return leave;
    } catch (e) {
      // Without a dialog nothing could be closed any more.
      this.o.log(`leave: ${(e as Error).message}`);
      return true;
    }
  }
}
