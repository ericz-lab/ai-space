/**
 * The first launch (no saved Space; docs/electron-desktop.md#connections-and-the-first-launch):
 * look at this computer's Space (src/main/local-space.ts) and connect to the one that answers;
 * with none, install the Server the client carries behind one progress bar (core's
 * `InstallProgress`), then wait for it. What the client may do is decided by the installed unit:
 * a managed Server that is stopped is started, one from a source checkout or one it cannot tell is
 * never installed over. The look saves nothing; the caller saves what was found. No Electron here.
 */
import { InstallProgress, type InstallOutcome } from "../core/first-launch.ts";
import type { FirstLaunchView } from "../shared/state.ts";
import type { LocalSpace } from "./local-space.ts";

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

  /** The look the welcome screen makes when it shows: what a click on Connect to Local will do. */
  async look(): Promise<void> {
    if (this.busy) return;
    this.set({ phase: "looking" });
    const st = await this.o.local.inspect();
    if (!this.busy) this.set({ phase: "choose", found: !!st.url, local: st.kind, bundled: !!st.payload });
  }

  /** Connect to Local AI Space: look again; connect to it, start it, or install it first. */
  async connectLocal(): Promise<InstallOutcome> {
    if (this.busy) return { ok: false, reason: "failed", tail: ["busy"] };
    this.busy = true;
    try {
      this.set({ phase: "connecting" });
      const st = await this.o.local.inspect();
      if (st.url) {
        await this.o.onFound(st.url);
        return { ok: true, url: st.url };
      }
      if (st.kind === "source" || st.kind === "unknown") {
        // Never installed over: a Server deployed from a checkout keeps its own unit.
        this.set({ phase: "failed", reason: st.kind, tail: [], ...(st.info?.root ? { detail: st.info.root } : {}) });
        return { ok: false, reason: "failed", tail: [] };
      }
      if (st.kind === "managed") {
        const r = await this.o.local.start();
        if (r.ok && r.state.url) {
          await this.o.onFound(r.state.url);
          return { ok: true, url: r.state.url };
        }
        const tail = r.ok ? [] : (r.tail ?? [r.error]);
        this.set({ phase: "failed", reason: "start", tail });
        return { ok: false, reason: "failed", tail };
      }
      const outcome = await this.install();
      if (outcome.ok) await this.o.onFound(outcome.url);
      else this.set({ phase: "failed", reason: outcome.reason, ...(outcome.code !== undefined ? { code: outcome.code } : {}), tail: outcome.tail });
      return outcome;
    } finally {
      this.busy = false;
    }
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
