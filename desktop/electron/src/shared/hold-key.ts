/**
 * The keys held to talk in any app (docs/electron-desktop.md#voice-in-any-app), and when holding one means
 * "talk". Pure: src/main/voice-keys.ts feeds it what the native key hook (uiohook-napi, libuiohook)
 * sees and runs its timer; the tests check the decisions.
 *
 * The keys are the retired native clients' where libuiohook can see them:
 *
 * - **macOS**: the native Mac client held fn, but libuiohook reports no event for fn (its `flagsChanged`
 *   handler knows only ⇧ ⌃ ⌥ ⌘ on either side and Caps Lock), so fn cannot be used here. Voice
 *   input holds **right ⌘** by default (or right ⌥); a spoken note holds **right ⌥** (the Mac's
 *   key), or right ⌘.
 * - **Windows**: **Right Ctrl** (default) or Right Alt, as the native Windows client had them.
 * - **Linux (X11)**: Right Ctrl (default), Right Alt, Right Super, Menu, Pause or Scroll Lock. Under
 *   Wayland no app sees another's keys: `ai-space --dictate`, bound to a shortcut, toggles instead.
 *
 * The rule (the native clients' `FnHoldRules` and `HoldKeyRules`): a press arms a 0.25 s
 * timer and recording starts only if the key is still held alone when it runs out. A tap does
 * nothing; the key pressed while another key is down, or another key pressed before the timer runs
 * out, is a combination and does nothing until it comes up. Every key offered is a modifier people
 * use in shortcuts, so a key pressed while already recording cancels it and nothing is sent (a slow
 * ⌘C or Ctrl+C must not paste a transcript). Letting go stops. A release the hook missed is caught
 * by `poll` (the caller's reading of whether the key is still down).
 */
import type { Platform } from "./platform.ts";

export type HoldKeyId = "rightCommand" | "rightOption" | "rightCtrl" | "rightAlt" | "rightSuper" | "menu" | "pause" | "scrollLock";

/** libuiohook's virtual key codes (uiohook-napi's `UiohookKey`, plus VC_CONTEXT_MENU and VC_PAUSE), copied so this stays pure. */
export const HOOK_CODE: Record<HoldKeyId, number> = {
  rightCommand: 0x0e5c,
  rightOption: 0x0e38,
  rightCtrl: 0x0e1d,
  rightAlt: 0x0e38,
  rightSuper: 0x0e5c,
  menu: 0x0e5d,
  pause: 0x0e45,
  scrollLock: 0x0046,
};
export const HOOK_ESCAPE = 0x0001;
export const HOOK_V = 0x002f;
export const HOOK_CTRL = 0x001d;
export const HOOK_META = 0x0e5b;
/** Tapped on Windows when a hold starts, so letting go of Alt alone does not open a menu bar (the native Windows client typed 0xE8). */
export const HOOK_F24 = 0x0076;

/** The keys offered on each system, the default first. */
export function holdKeys(platform: Platform, use: "dictation" | "notes"): HoldKeyId[] {
  if (platform === "darwin") return use === "dictation" ? ["rightCommand", "rightOption"] : ["rightOption", "rightCommand"];
  if (platform === "win32") return use === "dictation" ? ["rightCtrl", "rightAlt"] : ["rightAlt", "rightCtrl"];
  return use === "dictation" ? ["rightCtrl", "rightAlt", "rightSuper", "menu", "pause", "scrollLock"] : ["rightAlt", "rightCtrl", "rightSuper", "menu", "pause", "scrollLock"];
}

export const defaultHoldKey = (platform: Platform, use: "dictation" | "notes"): HoldKeyId => holdKeys(platform, use)[0]!;

/** A saved key, read for this system: one it does not offer is its default. */
export function holdKeyOf(saved: unknown, platform: Platform, use: "dictation" | "notes"): HoldKeyId {
  const offered = holdKeys(platform, use);
  return typeof saved === "string" && (offered as string[]).includes(saved) ? (saved as HoldKeyId) : offered[0]!;
}

/** The key cap as the overlay and Preferences show it. */
export function holdKeyLabel(key: HoldKeyId, lang: "en" | "zh"): string {
  const zh = lang === "zh";
  switch (key) {
    case "rightCommand":
      return zh ? "右 ⌘" : "right ⌘";
    case "rightOption":
      return zh ? "右 ⌥" : "right ⌥";
    case "rightCtrl":
      return zh ? "右 Ctrl" : "Right Ctrl";
    case "rightAlt":
      return zh ? "右 Alt" : "Right Alt";
    case "rightSuper":
      return zh ? "右 Super" : "Right Super";
    case "menu":
      return zh ? "菜单键" : "Menu";
    case "pause":
      return "Pause";
    case "scrollLock":
      return "Scroll Lock";
  }
}

/** How long the key must be held alone before it counts. */
export const HOLD_DELAY_MS = 250;
/** A key seen down this long ago with no release is forgotten (a release the hook missed must not spoil every later press). */
export const STALE_OTHER_MS = 30_000;

export type HoldAction = { kind: "none" } | { kind: "arm"; token: number } | { kind: "start" } | { kind: "stop" } | { kind: "cancel" };
const NONE: HoldAction = { kind: "none" };

type Phase = "idle" | "armed" | "recording" | "spoiled";

/** One hold key's rules. Feed every key the hook sees (down and up, repeats included). */
export class HoldRules {
  private phase: Phase = "idle";
  private token = 0;
  private readonly others = new Map<number, number>();

  constructor(readonly code: number) {}

  /** The key is down in a way this tracks: the caller polls for a missed release meanwhile. */
  get holding(): boolean {
    return this.phase !== "idle";
  }
  get recording(): boolean {
    return this.phase === "recording";
  }

  feed(code: number, down: boolean, at: number): HoldAction {
    if (code !== this.code) {
      if (!down) {
        this.others.delete(code);
        return NONE;
      }
      const repeat = this.others.has(code);
      this.others.set(code, at);
      if (this.phase === "armed") {
        this.phase = "spoiled";
        return NONE;
      }
      if (this.phase === "recording" && !repeat) {
        this.phase = "spoiled";
        return { kind: "cancel" };
      }
      return NONE;
    }
    if (down) {
      // A repeat while held, or a second down without an up, changes nothing.
      if (this.phase !== "idle") return NONE;
      for (const [k, since] of this.others) if (at - since > STALE_OTHER_MS) this.others.delete(k);
      if (this.others.size > 0) {
        this.phase = "spoiled";
        return NONE;
      }
      this.phase = "armed";
      return { kind: "arm", token: ++this.token };
    }
    const was = this.phase;
    this.phase = "idle";
    return was === "recording" ? { kind: "stop" } : NONE;
  }

  /** The timer of `arm(token)` ran out. */
  elapsed(token: number): HoldAction {
    if (this.phase !== "armed" || token !== this.token) return NONE;
    this.phase = "recording";
    return { kind: "start" };
  }

  /** What a reading of the key's state says: up while held is the release the hook missed. */
  poll(down: boolean): HoldAction {
    if (down || this.phase === "idle") return NONE;
    const was = this.phase;
    this.phase = "idle";
    return was === "recording" ? { kind: "stop" } : NONE;
  }

  /** The setting went off, or the hook started again: forget everything. */
  reset(): void {
    this.phase = "idle";
    this.others.clear();
  }
}

/**
 * `ai-space --dictate` (Wayland, or wherever the hook cannot run): each run toggles. The first
 * starts a recording, the next stops it; while the text is on its way a press does nothing, and a
 * press while the Space is still being asked cancels (the native Linux client's rule).
 */
export function toggleAction(busy: "idle" | "asking" | "recording" | "finishing"): "start" | "stop" | "cancel" | "none" {
  switch (busy) {
    case "idle":
      return "start";
    case "asking":
      return "cancel";
    case "recording":
      return "stop";
    case "finishing":
      return "none";
  }
}

/** `ai-space --note`: the same toggle for a spoken note (a Wayland desktop without the portal's shortcuts, or any desktop shortcut). */
export const noteToggleAction = toggleAction;

// ---------------------------------------------------------------- Windows: AltGr

/** libuiohook's Left Ctrl (VC_CONTROL_L). */
export const HOOK_CTRL_L = 0x001d;
/** How close before Right Alt's down the made-up Left Ctrl of AltGr comes (Windows sends both at once). */
export const ALTGR_WINDOW_MS = 30;

/**
 * On a keyboard layout with AltGr (German, French, Polish, …), Windows reports Right Alt as Left
 * Ctrl + Right Alt: a Left Ctrl down comes just before every Right Alt down (and its repeats), and
 * its up with Right Alt's. Fed to the hold rules as they come, that Left Ctrl would make every hold of
 * Right Alt a combination, so nothing would ever record. This filter drops the made-up Left Ctrl
 * while Right Alt is down and says that the layout has AltGr (Preferences then offers Right Ctrl,
 * since AltGr with a letter types a character there). A real Left Ctrl, pressed on its own or more
 * than 30 ms before Right Alt, passes.
 */
export class AltGrFilter {
  /** A Left Ctrl down held back: AltGr's, if Right Alt follows at once. */
  private pending: number | null = null;
  /** A real Left Ctrl, given to the rules, is down: its repeats pass. */
  private realCtrl = false;
  /** AltGr's made-up Left Ctrl is down: its repeats and its up are dropped. */
  private phantom = false;
  /** Right Alt is down as AltGr. */
  private altGrAlt = false;
  /** Seen at least once: this layout makes Right Alt into AltGr. */
  seen = false;

  /** Which events go on to the hold rules, in order (a held-back Left Ctrl down is given back when it was real). */
  feed(code: number, down: boolean, at: number): { code: number; down: boolean }[] {
    if (code === HOOK_CTRL_L) {
      if (down) {
        if (this.realCtrl) return [{ code, down }];
        if (this.phantom || this.altGrAlt) {
          this.phantom = true;
          return [];
        }
        if (this.pending === null) this.pending = at;
        return [];
      }
      if (this.phantom) {
        this.phantom = false;
        return [];
      }
      if (this.pending !== null) {
        this.pending = null;
        return [
          { code, down: true },
          { code, down: false },
        ];
      }
      this.realCtrl = false;
      return [{ code, down: false }];
    }
    const out: { code: number; down: boolean }[] = [];
    if (this.pending !== null) {
      if (code === HOOK_CODE.rightAlt && down && at - this.pending <= ALTGR_WINDOW_MS) {
        this.phantom = true;
        this.altGrAlt = true;
        this.seen = true;
      } else {
        this.realCtrl = true;
        out.push({ code: HOOK_CTRL_L, down: true });
      }
      this.pending = null;
    }
    if (code === HOOK_CODE.rightAlt && !down) this.altGrAlt = false;
    out.push({ code, down });
    return out;
  }

  /** A Left Ctrl held back longer than the window is a real one: give it to the rules. */
  flush(at: number): { code: number; down: boolean }[] {
    if (this.pending === null || at - this.pending <= ALTGR_WINDOW_MS) return [];
    this.pending = null;
    this.realCtrl = true;
    return [{ code: HOOK_CTRL_L, down: true }];
  }
}

// ---------------------------------------------------------------- macOS: the modifier state, read while a hold lasts

/** NX_DEVICE*KEYMASK: the one key's own bit in CGEventSourceFlagsState (device-dependent flags). */
export const MAC_DEVICE_BIT: Partial<Record<HoldKeyId, number>> = { rightOption: 0x40, rightCommand: 0x10 };

/**
 * One reading of the modifier flags while a key is held (macOS, `CGEventSourceFlagsState` of the
 * HID system): `up` once the key's own bit, seen set during this hold, has been clear for two
 * readings in a row. A hold whose bit was never seen set says nothing (a system that does not
 * report the device bits never ends a hold early).
 */
export class FlagsProbe {
  private seenDown = false;
  private clear = 0;
  constructor(private readonly bit: number) {}
  read(flags: number): "down" | "up" | "unknown" {
    if (flags & this.bit) {
      this.seenDown = true;
      this.clear = 0;
      return "down";
    }
    if (!this.seenDown) return "unknown";
    this.clear++;
    return this.clear >= 2 ? "up" : "down";
  }
}

// ---------------------------------------------------------------- Wayland: the portal's shortcuts as a held key

/**
 * The portal's `Activated` and `Deactivated` as a key's down and up. A backend that reports no
 * release (never a `Deactivated`) turns the shortcut into a toggle: a second press, more than 150 ms
 * after the last, ends the hold; closer ones are the key's repeats.
 */
export class PortalHold {
  private down = false;
  private releases = false;
  private last = 0;
  feed(activated: boolean, at: number): "down" | "up" | "none" {
    if (!activated) {
      this.releases = true;
      if (!this.down) return "none";
      this.down = false;
      return "up";
    }
    const gap = at - this.last;
    this.last = at;
    if (!this.down) {
      this.down = true;
      return "down";
    }
    if (this.releases || gap < 150) return "none";
    this.down = false;
    return "up";
  }
  /** The backend has been seen to report releases. */
  get holds(): boolean {
    return this.releases;
  }
  reset(): void {
    this.down = false;
  }
}
