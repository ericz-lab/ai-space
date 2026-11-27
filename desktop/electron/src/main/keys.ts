/**
 * The capsule key on this machine (docs/electron-desktop.md#the-key). `globalShortcut` registers
 * the accelerator, which swallows it and tells us it went down; Electron has no key-up for it, so a
 * native key hook (uiohook-napi, libuiohook) reports the release. The hook is optional:
 *
 * - it is loaded at run time, and a module that does not load leaves the hook out;
 * - on macOS it needs Accessibility; it is not started (and the system's prompt not shown) until
 *   this process is trusted: `systemPreferences.isTrustedAccessibilityClient(false)`;
 * - on Wayland it would see only XWayland windows, so it is not used there.
 *
 * Without the hook, hold to talk is not possible and the key works as press once to start, press
 * again to finish; Settings says why. The hook runs only while hold mode is on and only acts while
 * a press is in progress: it looks at the key's and its modifiers' releases and at Esc, nothing else.
 * The decisions are the pure `KeyMachine` (shared/key-machine.ts).
 */
import { globalShortcut, systemPreferences } from "electron";
import { HOOK_ESCAPE, hookCodes } from "../shared/keys.ts";
import { type KeyEffect, KeyMachine, type PressMode } from "../shared/key-machine.ts";

export type HookStatus =
  | { state: "running" }
  | { state: "off" }
  /** Hold mode cannot work: why, in the words Settings shows. */
  | { state: "unavailable"; reason: "load-failed" | "permission" | "wayland" | "start-failed"; detail?: string };

export type RegisterResult = { ok: true } | { ok: false; reason: "taken" | "invalid" };

export interface KeyWatcher {
  /** Register the accelerator in place of the current one; on a failure the current one stays. */
  register(accelerator: string): RegisterResult;
  readonly accelerator: string | null;
  readonly registered: boolean;
  /** hold or toggle as the person chose; the machine may run toggle when the hook is not there. */
  setMode(mode: PressMode): void;
  readonly chosenMode: PressMode;
  readonly effectiveMode: PressMode;
  readonly hook: HookStatus;
  /** Look again (macOS: after the person granted Accessibility). */
  recheck(): void;
  /** Back to idle (the capsule ended the press itself). */
  reset(): void;
  /** Let the key go while Settings records a new one (so the page sees the press), and take it back. */
  suspend(on: boolean): void;
  /** Feed the machine directly (the developer drive, AI_SPACE_DEV_DRIVE=1). */
  feed(input: { type: "down" } | { type: "up" } | { type: "esc" }): void;
  dispose(): void;
}

type Hook = { on(ev: "keyup" | "keydown", fn: (e: { keycode: number }) => void): void; removeAllListeners(): void; start(): void; stop(): void };

/** uiohook-napi, if it loads here. */
function loadHook(): { hook: Hook } | { error: string } {
  try {
    // Kept out of the bundle (build.ts `external`); unpacked from the asar in a package (package.ts).
    const mod = require("uiohook-napi") as { uIOhook: Hook };
    return { hook: mod.uIOhook };
  } catch (e) {
    return { error: (e as Error).message ?? String(e) };
  }
}

export const isWayland = (env: Record<string, string | undefined> = process.env) => process.platform === "linux" && (env.XDG_SESSION_TYPE === "wayland" || (!!env.WAYLAND_DISPLAY && !env.DISPLAY));

export class SystemKeyWatcher implements KeyWatcher {
  private acc: string | null = null;
  private mode: PressMode;
  private readonly machine: KeyMachine;
  private hookObj: Hook | null = null;
  private hookStatus: HookStatus = { state: "off" };
  private tick: ReturnType<typeof setInterval> | null = null;
  private codes: { key: number; modifiers: number[] } | null = null;

  constructor(
    mode: PressMode,
    private readonly onEffect: (effect: KeyEffect) => void,
    private readonly log: (line: string) => void = () => {},
  ) {
    this.mode = mode;
    this.machine = new KeyMachine({ mode });
    this.applyMode();
  }

  get accelerator() {
    return this.acc;
  }
  get registered() {
    return this.acc !== null && globalShortcut.isRegistered(this.acc);
  }
  get chosenMode() {
    return this.mode;
  }
  get effectiveMode(): PressMode {
    return this.machine.mode;
  }
  get hook() {
    return this.hookStatus;
  }

  register(accelerator: string): RegisterResult {
    const codes = hookCodes(accelerator);
    if (!codes) return { ok: false, reason: "invalid" };
    if (accelerator === this.acc && this.registered) return { ok: true };
    let ok = false;
    try {
      ok = globalShortcut.register(accelerator, () => this.input({ type: "down", at: Date.now() }));
    } catch {
      ok = false;
    }
    if (!ok) {
      this.log(`key: ${accelerator} could not be registered (taken by the system or another app)`);
      return { ok: false, reason: "taken" };
    }
    if (this.acc && this.acc !== accelerator) globalShortcut.unregister(this.acc);
    this.acc = accelerator;
    this.codes = codes;
    this.machine.feed({ type: "reset" });
    this.log(`key: ${accelerator} registered`);
    return { ok: true };
  }

  setMode(mode: PressMode): void {
    this.mode = mode;
    this.applyMode();
  }

  recheck(): void {
    this.applyMode();
  }

  reset(): void {
    this.machine.feed({ type: "reset" });
    this.stopTick();
  }

  suspend(on: boolean): void {
    if (!this.acc) return;
    if (on) globalShortcut.unregister(this.acc);
    else if (!globalShortcut.isRegistered(this.acc)) {
      try {
        globalShortcut.register(this.acc, () => this.input({ type: "down", at: Date.now() }));
      } catch {
        // reported by `registered` in Settings
      }
    }
  }

  feed(input: { type: "down" } | { type: "up" } | { type: "esc" }): void {
    this.input(input.type === "esc" ? input : { ...input, at: Date.now() });
  }

  dispose(): void {
    if (this.acc) globalShortcut.unregister(this.acc);
    this.acc = null;
    this.stopHook();
    this.stopTick();
  }

  private input(i: Parameters<KeyMachine["feed"]>[0]): void {
    const effect = this.machine.feed(i);
    if (this.machine.state.phase === "idle") this.stopTick();
    else this.startTick();
    if (effect) this.onEffect(effect);
  }

  /** hold needs the hook; start it when it can run, else fall back to toggle. */
  private applyMode(): void {
    if (this.mode === "toggle") {
      this.stopHook();
      this.hookStatus = { state: "off" };
      this.machine.setMode("toggle");
      return;
    }
    const status = this.startHook();
    this.hookStatus = status;
    this.machine.setMode(status.state === "running" ? "hold" : "toggle");
    if (status.state !== "running") this.log(`key: hold to talk is not available (${status.state === "unavailable" ? status.reason : ""}); press once to start, again to finish`);
  }

  private startHook(): HookStatus {
    if (this.hookObj) return { state: "running" };
    if (isWayland()) return { state: "unavailable", reason: "wayland" };
    if (process.platform === "darwin" && !systemPreferences.isTrustedAccessibilityClient(false)) return { state: "unavailable", reason: "permission" };
    const loaded = loadHook();
    if ("error" in loaded) return { state: "unavailable", reason: "load-failed", detail: loaded.error };
    const hook = loaded.hook;
    hook.on("keyup", (e) => {
      if (this.machine.state.phase === "idle" || !this.codes) return;
      if (e.keycode === this.codes.key || this.codes.modifiers.includes(e.keycode)) this.input({ type: "up", at: Date.now() });
    });
    hook.on("keydown", (e) => {
      if (this.machine.state.phase !== "idle" && e.keycode === HOOK_ESCAPE) this.input({ type: "esc" });
    });
    try {
      hook.start();
    } catch (e) {
      hook.removeAllListeners();
      const msg = (e as Error).message ?? String(e);
      return { state: "unavailable", reason: /AXAPI|accessib/i.test(msg) ? "permission" : "start-failed", detail: msg };
    }
    this.hookObj = hook;
    this.log("key: native key hook running (hold to talk)");
    return { state: "running" };
  }

  private stopHook(): void {
    if (!this.hookObj) return;
    try {
      this.hookObj.stop();
    } catch {
      // stopping a hook that already ended
    }
    this.hookObj.removeAllListeners();
    this.hookObj = null;
  }

  private startTick(): void {
    if (this.tick) return;
    this.tick = setInterval(() => this.input({ type: "tick", at: Date.now() }), 1_000);
  }

  private stopTick(): void {
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
  }
}
