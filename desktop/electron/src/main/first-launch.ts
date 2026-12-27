/**
 * The first launch (no saved Space; docs/electron-desktop.md#connections-and-the-first-launch):
 * look at this computer's Space (src/main/local-space.ts) before anything is asked. One that answers
 * is connected to, a managed Server that is stopped is started; with none, the welcome screen's one
 * button installs the Server the client carries behind one progress bar (core's `InstallProgress`),
 * then waits for it. What the client may do is decided by the installed unit: one from a source
 * checkout or one it cannot tell is never installed over.
 *
 * Acting by itself happens at the start of the client only (`watchConnections`): after the last
 * saved Space is removed the client looks, and waits for a click. The look saves nothing; the caller
 * saves what was found. No Electron here.
 */
import { InstallProgress, type InstallOutcome } from "../core/first-launch.ts";
import type { FirstLaunchView } from "../shared/state.ts";
import type { LocalSpace, LocalState } from "./local-space.ts";

export type FirstLaunchOptions = {
  local: LocalSpace;
  onState: (v: FirstLaunchView) => void;
  /** A Space was found or installed here: save it and show it. */
  onFound: (url: string) => Promise<void> | void;
  log?: (line: string) => void;
  now?: () => number;
  /** How often the bar is drawn again between the installer's steps (ms); 0 draws it only at each step and look (the tests). */
  tick?: number;
};

export class FirstLaunch {
  state: FirstLaunchView = { phase: "looking" };
  private busy = false;
  constructor(private readonly o: FirstLaunchOptions) {}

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
    this.set({ phase: "choose", found: !!st.url, local: st.kind, bundled: !!st.payload, ...(st.info?.root ? { detail: st.info.root } : {}) });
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
   * installed. `still` says whether the client may still do this by itself: false once a Space was
   * saved or removed meanwhile.
   */
  async open(still: () => boolean = () => true): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.set({ phase: "looking" });
      const st = await this.inspect();
      if (!still()) return this.choose(st);
      if (st.url) {
        this.set({ phase: "connecting" });
        await this.o.onFound(st.url);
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
    try {
      this.set({ phase: "connecting" });
      const st = await this.inspect();
      if (st.url) {
        await this.o.onFound(st.url);
        return { ok: true, url: st.url };
      }
      if (st.kind === "source" || st.kind === "unknown") {
        // Never installed over: a Server deployed from a checkout keeps its own unit.
        this.choose(st);
        return { ok: false, reason: "failed", tail: [] };
      }
      if (st.kind === "managed") return await this.start();
      if (!st.payload) {
        this.choose(st);
        return { ok: false, reason: "payload", tail: [] };
      }
      const outcome = await this.install();
      if (outcome.ok) await this.o.onFound(outcome.url);
      else this.set({ phase: "failed", reason: outcome.reason, ...(outcome.code !== undefined ? { code: outcome.code } : {}), tail: outcome.tail });
      return outcome;
    } finally {
      this.busy = false;
    }
  }

  private async start(still: () => boolean = () => true): Promise<InstallOutcome> {
    this.set({ phase: "connecting", starting: true });
    const r = await this.o.local.start();
    if (r.ok && r.state.url) {
      if (still()) await this.o.onFound(r.state.url);
      else this.choose(r.state);
      return { ok: true, url: r.state.url };
    }
    const tail = r.ok ? [] : (r.tail ?? [r.error]);
    this.set({ phase: "failed", reason: "start", tail });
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

/**
 * When the first launch acts by itself. With no Space saved at the start of the client it opens this
 * computer's; when the last saved one is removed later it only looks, so the Space just removed does
 * not come back by itself (it would, as soon as it answers). With a Space saved it does nothing.
 */
export function watchConnections(fl: Pick<FirstLaunch, "look" | "open">, connections: { all(): readonly unknown[]; onChange(fn: () => void): unknown }): Promise<void> {
  let saved = connections.all().length > 0;
  let changed = false;
  connections.onChange(() => {
    changed = true;
    const now = connections.all().length > 0;
    if (saved && !now) void fl.look();
    saved = now;
  });
  return saved ? Promise.resolve() : fl.open(() => !changed);
}
