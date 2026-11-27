/**
 * The capsule key as a pure state machine (docs/electron-desktop.md#the-key). It sees the key go
 * down (Electron's `globalShortcut`, which also swallows it), the key come up (a native key hook,
 * when there is one), Esc, and the clock; it answers what the capsule should do.
 *
 * - **hold** (按住说话): down opens the capsule listening; up finishes. Up within `tapMs` is a tap:
 *   the capsule turns into the typing box instead. Needs key-up, so only with the hook.
 * - **toggle** (按一下开始，再按一下结束): a press starts, the next press finishes. Works with key-down
 *   only. A held key repeats (Windows and X11 send the hot key again and again); a repeat is told
 *   from a second press by the up seen in between (with the hook), or else by time: nothing within
 *   `minMs` of the start, nor within `repeatGapMs` of the previous down, counts as a press.
 * - Esc cancels in both. After `maxMs` the session finishes by itself.
 *
 * No Electron here.
 */
export type PressMode = "hold" | "toggle";

export type KeyInput = { type: "down"; at: number } | { type: "up"; at: number } | { type: "esc" } | { type: "tick"; at: number } | { type: "reset" };

/** What the capsule should do now. */
export type KeyEffect = "start" | "finish" | "cancel" | "type";

export type KeyState =
  | { phase: "idle" }
  /** hold: the key is down since `since`; `last` is the latest down (a repeat). */
  | { phase: "held"; since: number; last: number }
  /** toggle: listening since `since`; `upSeen` when the key was let go since the last down. */
  | { phase: "on"; since: number; last: number; upSeen: boolean };

export type KeyOptions = { mode: PressMode; tapMs?: number; maxMs?: number; minMs?: number; repeatGapMs?: number };

export const TAP_MS = 300;
export const MAX_MS = 90_000;
export const TOGGLE_MIN_MS = 700;
export const REPEAT_GAP_MS = 150;

export const IDLE: KeyState = { phase: "idle" };

export function keyStep(s: KeyState, input: KeyInput, o: KeyOptions): { state: KeyState; effect?: KeyEffect } {
  const tapMs = o.tapMs ?? TAP_MS;
  const maxMs = o.maxMs ?? MAX_MS;
  if (input.type === "reset") return { state: IDLE };
  if (input.type === "esc") return s.phase === "idle" ? { state: s } : { state: IDLE, effect: "cancel" };
  if (input.type === "tick") {
    if (s.phase !== "idle" && input.at - s.since >= maxMs) return { state: IDLE, effect: "finish" };
    return { state: s };
  }

  switch (s.phase) {
    case "idle":
      if (input.type !== "down") return { state: s };
      return o.mode === "hold" ? { state: { phase: "held", since: input.at, last: input.at }, effect: "start" } : { state: { phase: "on", since: input.at, last: input.at, upSeen: false }, effect: "start" };

    case "held":
      if (input.type === "down") return { state: { ...s, last: input.at } }; // a repeat while held
      return input.at - s.since < tapMs ? { state: IDLE, effect: "type" } : { state: IDLE, effect: "finish" };

    case "on": {
      if (input.type === "up") return { state: { ...s, upSeen: true } };
      const minMs = o.minMs ?? TOGGLE_MIN_MS;
      const gap = o.repeatGapMs ?? REPEAT_GAP_MS;
      const press = s.upSeen || (input.at - s.since >= minMs && input.at - s.last >= gap);
      return press ? { state: IDLE, effect: "finish" } : { state: { ...s, last: input.at } };
    }
  }
}

/** A machine with its state, for the glue code. */
export class KeyMachine {
  private s: KeyState = IDLE;
  constructor(private opts: KeyOptions) {}
  get state(): KeyState {
    return this.s;
  }
  get mode(): PressMode {
    return this.opts.mode;
  }
  setMode(mode: PressMode): void {
    this.opts = { ...this.opts, mode };
    this.s = IDLE;
  }
  feed(input: KeyInput): KeyEffect | undefined {
    const r = keyStep(this.s, input, this.opts);
    this.s = r.state;
    return r.effect;
  }
}
