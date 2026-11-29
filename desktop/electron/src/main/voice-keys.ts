/**
 * The hold keys on this computer (docs/electron-desktop.md#voice-in-any-app), through a native key hook:
 * uiohook-napi (libuiohook), which sees every key's down and up in every app. Electron's own
 * `globalShortcut` cannot take a bare modifier and has no key-up, so the hook is the only way. The
 * decisions are the pure `HoldRules` (src/shared/hold-key.ts); this feeds them and runs the timers.
 *
 * The hook is optional and runs only while a hold key is on:
 * - it is loaded at run time (kept out of the bundle, build.ts; unpacked from the asar, package.ts),
 *   and a module that does not load leaves it out;
 * - on macOS it needs Accessibility (seeing other apps' keys and posting the paste); it is not
 *   started until `isTrustedAccessibilityClient(false)` says so;
 * - under Wayland it would see only XWayland windows, so it is not used there (`--dictate` instead).
 *
 * It keeps no key (every key goes on to the app in front) and posts two: the paste keystroke, and
 * on Windows an F24 tap when a hold starts, so letting go of Alt alone does not open a menu bar
 * (the retired Windows client typed the unassigned 0xE8). A release the hook missed is caught by reading
 * the modifier state that every later event of the hook carries (a mouse move is enough); on macOS
 * the modifier state is also read every 100 ms while a key is held (`probe`, src/main/mac/flags-probe.ts),
 * so a release no later event reveals ends the hold too; elsewhere that ends with the recording's 90 seconds.
 *
 * Windows: on a keyboard layout with AltGr, Right Alt comes as Left Ctrl + Right Alt; the made-up
 * Left Ctrl is dropped (`AltGrFilter`) and `altGr` says so (Preferences offers Right Ctrl). The hook
 * is started again after the computer wakes and after the screen is unlocked (`restart`): Windows
 * removes a low-level hook that once answered too slowly, without telling it.
 */
import { systemPreferences } from "electron";
import { ALTGR_WINDOW_MS, AltGrFilter, HOLD_DELAY_MS, HOOK_CODE, HOOK_CTRL, HOOK_F24, HOOK_META, HOOK_V, type HoldKeyId, HoldRules } from "../shared/hold-key.ts";
import { keySession } from "../shared/key-modes.ts";
import { asPlatform, type Platform } from "../shared/platform.ts";

export type HookStatus =
  | { state: "running" }
  | { state: "off" }
  | { state: "unavailable"; reason: "load-failed" | "permission" | "wayland" | "start-failed"; detail?: string };

export type HoldBinding = { id: string; key: HoldKeyId; start(): void; stop(): void; cancel(): void };

/** Reads whether a held key is still down while the hold lasts (macOS); `onUp` when it is not. Returns the way to stop. */
export type ModifierProbe = (key: HoldKeyId, onUp: () => void) => (() => void) | null;

export type KeyHookOptions = {
  probe?: ModifierProbe;
  /** A bound key went down (Preferences' first-use check: the hook sees it). */
  onSeen?: (id: string) => void;
  /** The layout was seen to make Right Alt into AltGr (Windows). */
  onAltGr?: () => void;
};

type HookEvent = { keycode: number; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean };
type Hook = {
  on(ev: "keydown" | "keyup" | "mousemove" | "mousedown" | "wheel", fn: (e: HookEvent) => void): void;
  removeAllListeners(): void;
  start(): void;
  stop(): void;
  keyTap(key: number, modifiers?: number[]): void;
};

/** A Wayland session (src/shared/key-modes.ts): the hook would see only XWayland's windows, so the portal's shortcuts stand in. */
export const isWayland = (env: Record<string, string | undefined> = process.env) => keySession(asPlatform(process.platform), env) === "wayland";

let loaded: { hook: Hook } | { error: string } | null = null;
function loadHook(): { hook: Hook } | { error: string } {
  if (loaded) return loaded;
  try {
    // Kept out of the bundle (build.ts `external`); unpacked from the asar in a package (package.ts).
    const mod = require("uiohook-napi") as { uIOhook: Hook };
    loaded = { hook: mod.uIOhook };
  } catch (e) {
    loaded = { error: (e as Error).message ?? String(e) };
  }
  return loaded;
}

/** The modifier flag a hold key's own down sets, for the missed-release reading; none for Menu, Pause, Scroll Lock. */
const FLAG: Partial<Record<HoldKeyId, keyof HookEvent>> = { rightCommand: "metaKey", rightSuper: "metaKey", rightOption: "altKey", rightAlt: "altKey", rightCtrl: "ctrlKey" };

type Bound = { b: HoldBinding; rules: HoldRules };

export class KeyHook {
  private hook: Hook | null = null;
  private bound: Bound[] = [];
  private status: HookStatus = { state: "off" };
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly altGr: AltGrFilter | null;
  private altGrTimer: ReturnType<typeof setTimeout> | null = null;
  private probes = new Map<Bound, () => void>();

  constructor(
    private readonly platform: Platform,
    private readonly log: (line: string) => void,
    /** The developer drive: no native hook; keys come from `feed`. */
    private readonly dry = false,
    private readonly opts: KeyHookOptions = {},
  ) {
    this.altGr = platform === "win32" ? new AltGrFilter() : null;
  }

  /** This layout's Right Alt is AltGr (seen once since the start). */
  get altGrSeen(): boolean {
    return !!this.altGr?.seen;
  }

  get state(): HookStatus {
    return this.status;
  }

  /** The keys to watch now; none stops the hook. Answers whether it runs. */
  set(bindings: HoldBinding[]): HookStatus {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const stop of this.probes.values()) stop();
    this.probes.clear();
    this.bound = bindings.map((b) => ({ b, rules: new HoldRules(HOOK_CODE[b.key]) }));
    if (!bindings.length) {
      this.stopHook();
      this.status = { state: "off" };
      return this.status;
    }
    this.status = this.startHook();
    return this.status;
  }

  /** The hook's library loaded and keys may be posted to other apps (macOS: Accessibility). */
  canPost(): boolean {
    if (isWayland()) return false;
    if (this.platform === "darwin" && !systemPreferences.isTrustedAccessibilityClient(false)) return false;
    return "hook" in loadHook();
  }

  /** The paste keystroke to the app in front: ⌘V on macOS, Ctrl+V elsewhere. */
  paste(): boolean {
    const l = loadHook();
    if (!("hook" in l)) return false;
    l.hook.keyTap(HOOK_V, [this.platform === "darwin" ? HOOK_META : HOOK_CTRL]);
    return true;
  }

  dispose(): void {
    this.set([]);
  }

  /** A hold in progress ends as if let go (its release cannot reach the hook now). */
  release(why: string): void {
    for (const x of this.bound)
      if (x.rules.recording) {
        this.log(`voice: the hold ends: ${why}`);
        this.act(x, x.rules.poll(false));
      } else if (x.rules.holding) x.rules.poll(false);
  }

  /** The hook again from scratch (after sleep or a lock): a hold in progress ends as if let go. */
  restart(why: string): void {
    if (!this.hook || this.dry) return;
    this.release(why);
    for (const x of this.bound) x.rules.reset();
    this.stopHook();
    this.status = this.startHook();
    this.log(`voice: the key hook started again (${why}): ${this.status.state}`);
  }

  /** A key as the hook would report it (the developer drive). */
  feed(code: number, down: boolean, mods: Partial<Pick<HookEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">> = {}): void {
    this.key({ keycode: code, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...mods }, down);
  }

  private startHook(): HookStatus {
    if (this.hook || this.dry) return { state: "running" };
    if (isWayland()) return { state: "unavailable", reason: "wayland" };
    if (this.platform === "darwin" && !systemPreferences.isTrustedAccessibilityClient(false)) return { state: "unavailable", reason: "permission" };
    const l = loadHook();
    if ("error" in l) {
      this.log(`voice: the key hook did not load: ${l.error}`);
      return { state: "unavailable", reason: "load-failed", detail: l.error };
    }
    const hook = l.hook;
    hook.on("keydown", (e) => this.key(e, true));
    hook.on("keyup", (e) => this.key(e, false));
    const seen = (e: HookEvent) => this.seen(e);
    hook.on("mousemove", seen);
    hook.on("mousedown", seen);
    hook.on("wheel", seen);
    try {
      hook.start();
    } catch (e) {
      hook.removeAllListeners();
      const msg = (e as Error).message ?? String(e);
      this.log(`voice: the key hook did not start: ${msg}`);
      return { state: "unavailable", reason: /AXAPI|accessib/i.test(msg) ? "permission" : "start-failed", detail: msg };
    }
    this.hook = hook;
    this.log("voice: the key hook runs");
    return { state: "running" };
  }

  private stopHook(): void {
    if (!this.hook) return;
    try {
      this.hook.stop();
    } catch {
      // a hook that already ended
    }
    this.hook.removeAllListeners();
    this.hook = null;
    this.log("voice: the key hook stopped");
  }

  private key(e: HookEvent, down: boolean): void {
    // Our own F24 (Windows) is not a key of the person's.
    if (e.keycode === HOOK_F24) return;
    const at = Date.now();
    const events = this.altGr ? this.altGr.feed(e.keycode, down, at) : [{ code: e.keycode, down }];
    if (this.altGr) this.watchAltGr();
    for (const ev of events) this.rule(ev.code, ev.down, at);
    // Any other key's event tells whether a held key's modifier is still down.
    if (!this.bound.some((x) => x.rules.code === e.keycode)) this.seen(e);
  }

  private rule(code: number, down: boolean, at: number): void {
    for (const x of this.bound) {
      if (down && code === x.rules.code && !x.rules.holding) this.opts.onSeen?.(x.b.id);
      this.act(x, x.rules.feed(code, down, at));
    }
  }

  /** A Left Ctrl held back for AltGr is given to the rules once it cannot be AltGr's; the first AltGr seen is told. */
  private watchAltGr(): void {
    const f = this.altGr!;
    if (f.seen && !this.toldAltGr) {
      this.toldAltGr = true;
      this.log("voice: this keyboard layout makes Right Alt into AltGr (Left Ctrl + Right Alt)");
      this.opts.onAltGr?.();
    }
    if (this.altGrTimer) return;
    this.altGrTimer = setTimeout(() => {
      this.altGrTimer = null;
      const at = Date.now();
      for (const ev of f.flush(at)) this.rule(ev.code, ev.down, at);
    }, ALTGR_WINDOW_MS + 5);
  }
  private toldAltGr = false;

  /** An event after the press says whether the hold key's modifier is still down. */
  private seen(e: HookEvent): void {
    for (const x of this.bound) {
      if (!x.rules.holding) continue;
      const flag = FLAG[x.b.key];
      if (!flag) continue;
      if (!e[flag]) this.act(x, x.rules.poll(false));
    }
  }

  /** macOS: the key's state read while recording; a release the hook missed ends the hold. */
  private startProbe(x: Bound): void {
    if (!this.opts.probe || this.dry) return;
    const stop = this.opts.probe(x.b.key, () => {
      if (!this.probes.has(x)) return;
      this.log("voice: the key is up although the hook saw no release");
      this.act(x, x.rules.poll(false));
    });
    if (stop) this.probes.set(x, stop);
  }

  private stopProbe(x: Bound): void {
    this.probes.get(x)?.();
    this.probes.delete(x);
  }

  private act(x: Bound, a: ReturnType<HoldRules["feed"]>): void {
    switch (a.kind) {
      case "arm": {
        const t = setTimeout(() => {
          this.timers.delete(t);
          this.act(x, x.rules.elapsed(a.token));
        }, HOLD_DELAY_MS);
        this.timers.add(t);
        return;
      }
      case "start":
        if (this.platform === "win32" && (x.b.key === "rightAlt" || x.b.key === "rightCtrl")) {
          try {
            this.hook?.keyTap(HOOK_F24);
          } catch {}
        }
        this.startProbe(x);
        return x.b.start();
      case "stop":
        this.stopProbe(x);
        return x.b.stop();
      case "cancel":
        this.stopProbe(x);
        return x.b.cancel();
      case "none":
        return;
    }
  }
}
