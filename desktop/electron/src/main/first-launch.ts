/**
 * The first launch (no saved Space; docs/electron-desktop.md#connections-and-the-first-launch):
 * look at this computer's Space (src/main/local-space.ts) before anything is asked. One that answers
 * is connected to, a managed Server that is stopped is started; with none, the welcome screen's one
 * button installs the Server the client carries behind one progress bar (core's `InstallProgress`),
 * then waits for it. What the client may do is decided by the installed unit: one from a source
 * checkout or one it cannot tell is never installed over.
 *
 * What takes a while (a start, an install) opens its Space at the end only while nobody chose another:
 * a Space saved meanwhile, or the form for one being open, leaves this one ready behind its button.
 *
 * Acting by itself happens at the start of a client that has no Space yet (`watchConnections`): after
 * the last saved Space is removed the client looks, and waits for a click, at its next starts too. The look saves nothing; the caller
 * saves what was found. No Electron here.
 */
import { InstallProgress, type InstallOutcome } from "../core/first-launch.ts";
import type { FirstLaunchView } from "../shared/state.ts";
import { isSilent, type LocalSpace, type LocalState } from "./local-space.ts";

export type FirstLaunchOptions = {
  local: LocalSpace;
  onState: (v: FirstLaunchView) => void;
  /** A Space was found or installed here: save it and show it. */
  onFound: (url: string) => Promise<void> | void;
  /** Whether any Space is saved: then the one here is not opened over it. */
  saved: () => boolean;
  log?: (line: string) => void;
  now?: () => number;
  /** How often the bar is drawn again between the installer's steps (ms); 0 draws it only at each step and look (the tests). */
  tick?: number;
};

export class FirstLaunch {
  state: FirstLaunchView = { phase: "looking" };
  private busy = false;
  /** How often the saved Spaces changed, and whether the form for a Space on another computer is open. */
  private changes = 0;
  private away = false;
  constructor(private readonly o: FirstLaunchOptions) {}

  /** A Space was saved or removed: what is under way here does not open by itself any more. */
  changed(): void {
    this.changes++;
  }

  /** The form for a Space on another computer was opened or closed: nothing is opened over it. */
  elsewhere(open: boolean): void {
    this.away = open;
  }

  /** Whether what begins now may still open what it finds, asked when it has found it. */
  private asked(): () => boolean {
    const at = this.changes;
    return () => at === this.changes && !this.away && !this.o.saved();
  }

  private async found(st: LocalState & { url: string }, still: () => boolean): Promise<void> {
    if (!still()) return this.choose(st);
    await this.o.onFound(st.url);
  }

  private set(v: FirstLaunchView): void {
    this.state = v;
    this.o.onState(v);
  }

  private async inspect(): Promise<LocalState> {
    try {
      return await this.o.local.inspect();
    } catch (e) {
      // It cannot be told what is here: the person decides, nothing is installed.
      this.o.log?.(`first launch: look: ${(e as Error).message}`);
      return { kind: "unknown", update: false };
    }
  }

  /** The welcome screen after a look: what its button will do, or why there is none. */
  private choose(st: LocalState): void {
    this.set({ phase: "choose", found: !!st.url, local: st.kind, bundled: !!st.payload, ...(st.kind === "managed" && isSilent(st) ? { silent: true } : {}), ...(st.info?.root ? { detail: st.info.root } : {}) });
  }

  /** Looks, and does nothing with what it finds. */
  async look(): Promise<void> {
    if (this.busy) return;
    this.set({ phase: "looking" });
    const st = await this.inspect();
    if (!this.busy) this.choose(st);
  }

  /**
   * The start of the client, and Check Again: connects to the Space that answers here, starts a
   * managed one that is stopped; anything else is the person's to decide, so nothing is ever
   * installed.
   */
  async open(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const still = this.asked();
    try {
      this.set({ phase: "looking" });
      const st = await this.inspect();
      if (!still()) return this.choose(st);
      if (st.url) {
        this.set({ phase: "connecting" });
        await this.found({ ...st, url: st.url }, still);
      } else if (st.kind === "managed") await this.start(still);
      else this.choose(st);
    } finally {
      this.busy = false;
    }
  }

  /** Get Started: look again; connect to what answers, start it, or install it first. */
  async connectLocal(): Promise<InstallOutcome> {
    if (this.busy) return { ok: false, reason: "failed", tail: ["busy"] };
    this.busy = true;
    const still = this.asked();
    try {
      this.set({ phase: "connecting" });
      const st = await this.inspect();
      if (st.url) {
        await this.found({ ...st, url: st.url }, still);
        return { ok: true, url: st.url };
      }
      if (st.kind === "source" || st.kind === "unknown") {
        // Never installed over: a Server deployed from a checkout keeps its own unit.
        this.choose(st);
        return { ok: false, reason: "failed", tail: [] };
      }
      if (st.kind === "managed") return await this.start(still, isSilent(st));
      if (!st.payload) {
        this.choose(st);
        return { ok: false, reason: "payload", tail: [] };
      }
      const outcome = await this.install();
      if (outcome.ok) await this.found({ ...st, kind: "managed", url: outcome.url }, still);
      else this.set({ phase: "failed", reason: outcome.reason, ...(outcome.code !== undefined ? { code: outcome.code } : {}), tail: outcome.tail });
      return outcome;
    } finally {
      this.busy = false;
    }
  }

  /**
   * One that runs and does not answer may still be coming up: by itself the client only waits for it
   * (a start leaves a running unit alone); a click restarts it.
   */
  private async start(still: () => boolean, restart = false): Promise<InstallOutcome> {
    this.set({ phase: "connecting", starting: true });
    const r = await (restart ? this.o.local.restart() : this.o.local.start());
    if (r.ok && r.state.url) {
      await this.found({ ...r.state, url: r.state.url }, still);
      return { ok: true, url: r.state.url };
    }
    const tail = r.ok ? [] : (r.tail ?? [r.error]);
    this.set({ phase: "failed", reason: !r.ok && r.silent ? "hangs" : "start", tail });
    return { ok: false, reason: "failed", tail };
  }

  private async install(): Promise<InstallOutcome> {
    const now = this.o.now ?? Date.now;
    const progress = new InstallProgress(now());
    let starting = false;
    const show = () => this.set({ phase: "installing", progress: progress.value(now()), starting, stage: progress.stage });
    show();
    const tick = this.o.tick ?? 250;
    const timer = tick > 0 ? setInterval(show, tick) : undefined;
    try {
      return await this.o.local.install({
        onStage: (stage) => {
          progress.enter(stage, now());
          show();
        },
        onLine: (line) => {
          const before = progress.stage;
          progress.read(line, now());
          if (progress.stage !== before) {
            this.o.log?.(`installer: ${line.slice(0, 120)}`);
            show();
          }
        },
        onStarting: () => {
          starting = true;
          progress.enter("starting", now());
          show();
        },
        onWait: show,
      });
    } finally {
      if (timer) clearInterval(timer);
    }
  }
}

/** Whether the last saved Space was removed by the person, kept from one start of the client to the next. */
export type Removed = { get(): boolean; set(removed: boolean): unknown };

/**
 * When the first launch acts by itself. With no Space saved at the start of the client it opens this
 * computer's; once the last saved one was removed it only looks, then and at every later start, so a
 * Space that was removed does not come back by itself (it would, as soon as it answers). A Space
 * saved, whichever, ends that. With a Space saved it does nothing.
 */
export function watchConnections(fl: Pick<FirstLaunch, "look" | "open" | "changed">, connections: { all(): readonly unknown[]; onChange(fn: () => void): unknown }, removed: Removed): Promise<void> {
  let saved = connections.all().length > 0;
  connections.onChange(() => {
    fl.changed();
    const now = connections.all().length > 0;
    if (now === removed.get()) removed.set(!now);
    if (saved && !now) void fl.look();
    saved = now;
  });
  return saved ? Promise.resolve() : removed.get() ? fl.look() : fl.open();
}
