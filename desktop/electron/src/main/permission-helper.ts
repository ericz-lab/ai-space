/**
 * The permission helper's flow (docs/electron-desktop.md#the-permission-helper), without Electron:
 * the pane opened, the panel shown beside System Settings and moved with it, the permission looked
 * at once a second, and the panel gone once it is allowed, closed, or System Settings left. One at
 * a time: asked again it turns to the new permission. Everything runs only while the panel is open.
 * The rules are src/shared/permission-helper.ts; the window, the drag and the restart are
 * src/main/features/permission-helper.ts.
 */
import type { Rect } from "../shared/overlay.ts";
import { ALLOWED_MS, FRESH_MS, type HelpKind, type HelpPhase, phaseOf, type Place, placeAlone, placeBeside, placeKept, POLL_MS, REVEAL_MS, settingsLeft, type SettingsLook, type Side } from "../shared/permission-helper.ts";
import type { Grant } from "../shared/voice.ts";

export type HelperShown = { kind: HelpKind; phase: HelpPhase; side?: Side };

export type HelperDeps = {
  now(): number;
  every(ms: number, fn: () => void): () => void;
  after(ms: number, fn: () => void): () => void;
  /** System Settings at the permission's list. */
  openPane(kind: HelpKind): void;
  /** What this process may do now. */
  grant(kind: HelpKind): Grant | undefined;
  /** What a new process of this app may do (Screen Recording); undefined when not known. */
  fresh(): Promise<boolean | undefined>;
  watch(onLook: (l: SettingsLook) => void): () => void;
  /** The work area of the display a rectangle is on, or of the one under the pointer. */
  work(near?: Rect): Rect;
  panel: {
    /** Where the panel is now; null when there is none. */
    bounds(): Rect | null;
    /** What it says now; made, still unseen, when there is none. */
    show(v: HelperShown): void;
    move(p: Place): void;
    /** On screen from now on, taking no keyboard. */
    reveal(): void;
    close(): void;
  };
  log(line: string): void;
};

type Open = {
  kind: HelpKind;
  phase: HelpPhase;
  openedAt: number;
  look?: SettingsLook;
  seenAt?: number;
  ranAt?: number;
  fresh?: boolean;
  freshAt?: number;
  /** Where it was last put: anywhere else, the person moved it. */
  put?: Place;
  /** Its place relative to the window, once the person moved it. */
  offset?: { x: number; y: number };
  done?: (granted: boolean) => void;
  stops: (() => void)[];
};

export class PermissionHelper {
  private at: Open | null = null;

  constructor(private readonly d: HelperDeps) {}

  get phase(): HelpPhase | null {
    return this.at?.phase ?? null;
  }

  /** A click on a missing permission. `done` is called once, when the panel is gone, with whether this process has it. */
  open(kind: HelpKind, done?: (granted: boolean) => void): void {
    if (this.d.grant(kind) === "granted") {
      this.d.log(`permission helper: ${kind} is already allowed`);
      this.close();
      done?.(true);
      return;
    }
    const now = this.d.now();
    const was = this.at;
    const told = this.end();
    this.d.log(`permission helper: ${kind}`);
    // Open already, for the other permission: it stays where it is.
    const kept = was?.look?.onScreen ? { look: was.look, seenAt: now, ranAt: now, ...(was.put ? { put: was.put } : {}), ...(was.offset ? { offset: was.offset } : {}) } : {};
    const at: Open = { kind, phase: "drag", openedAt: now, ...kept, ...(done ? { done } : {}), stops: [] };
    this.at = at;
    this.d.openPane(kind);
    this.show();
    this.place();
    at.stops.push(
      this.d.watch((l) => this.at === at && this.looked(l)),
      this.d.every(POLL_MS, () => this.poll()),
      this.d.after(REVEAL_MS, () => this.d.panel.reveal()),
    );
    this.askFresh();
    told();
  }

  /** The page's height is known, or changed. */
  resized(): void {
    if (!this.at) return;
    this.noteMoved(this.at.look?.onScreen ? this.at.look.window : null);
    this.place();
  }

  close(): void {
    const told = this.end();
    this.d.panel.close();
    told();
  }

  /** The client quits: nothing runs on, and nobody is told. */
  dispose(): void {
    this.end();
  }

  /** This opening is over: its timers and its watch stop. Returns what tells who asked. */
  private end(): () => void {
    const at = this.at;
    if (!at) return () => {};
    this.at = null;
    for (const stop of at.stops) stop();
    return () => at.done?.(this.d.grant(at.kind) === "granted");
  }

  private show(): void {
    const { kind, phase, put } = this.at!;
    this.d.panel.show({ kind, phase, ...(put?.side ? { side: put.side } : {}) });
  }

  private looked(l: SettingsLook): void {
    const at = this.at!;
    const now = this.d.now();
    const was = at.look?.onScreen ? at.look.window : null;
    if (l.running) at.ranAt = now;
    if (l.onScreen) at.seenAt = now;
    if (l.onScreen && l.window && !(was && same(was, l.window))) {
      this.noteMoved(was);
      at.look = l;
      this.place();
      this.d.panel.reveal();
    } else at.look = l;
  }

  /** The panel is not where it was put: the person moved it. */
  private moved(b: Rect): boolean {
    const put = this.at!.put;
    return !!put && (Math.abs(b.x - put.x) > 1 || Math.abs(b.y - put.y) > 1);
  }

  /** Moved by the person, it keeps that place beside the window. */
  private noteMoved(window: Rect | null): void {
    const b = this.d.panel.bounds();
    if (b && window && this.moved(b)) this.at!.offset = { x: b.x - window.x, y: b.y - window.y };
  }

  private place(): void {
    const at = this.at!;
    const b = this.d.panel.bounds();
    if (!b) return;
    const window = at.look?.onScreen ? at.look.window : null;
    // The window is not there now: a panel that stood beside it, or was moved, stays where it is.
    if (!window && at.put && (at.seenAt !== undefined || this.moved(b))) return;
    const { width, height } = b;
    const work = this.d.work(window ?? undefined);
    const p = !window ? placeAlone({ work, width, height }) : at.offset ? placeKept({ window, offset: at.offset, work, width, height }) : placeBeside({ window, work, width, height });
    const turned = p.side !== at.put?.side;
    at.put = p;
    this.d.panel.move(p);
    if (turned) this.show();
  }

  private poll(): void {
    const at = this.at!;
    const phase = phaseOf(at.kind, this.d.grant(at.kind), at.fresh);
    if (phase !== at.phase) {
      this.d.log(`permission helper: ${at.kind}: ${phase}`);
      at.phase = phase;
      this.show();
      if (phase === "allowed") {
        for (const stop of at.stops.splice(0)) stop();
        at.stops.push(this.d.after(ALLOWED_MS, () => this.close()));
        return;
      }
    }
    // Allowed but for a restart: no longer about System Settings, so it stays for the button.
    if (at.phase === "restart") return;
    if (settingsLeft({ now: this.d.now(), openedAt: at.openedAt, ...(at.seenAt !== undefined ? { seenAt: at.seenAt } : {}), ...(at.ranAt !== undefined ? { ranAt: at.ranAt } : {}), ...(at.look ? { look: at.look } : {}) })) {
      this.d.log("permission helper: System Settings left");
      this.close();
      return;
    }
    if (at.freshAt === undefined || this.d.now() - at.freshAt >= FRESH_MS) this.askFresh();
  }

  /** One new process at a time, and only for Screen Recording. */
  private askFresh(): void {
    const at = this.at!;
    if (at.kind !== "screen") return;
    at.freshAt = Number.POSITIVE_INFINITY;
    void this.d.fresh().then((ok) => {
      at.fresh = ok;
      at.freshAt = this.d.now();
    });
  }
}

const same = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
