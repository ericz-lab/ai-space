/**
 * The capsule key as an Electron accelerator ("Alt+Space"), its label in the hints ("⌥ Space" on
 * macOS, "Alt Space" elsewhere), the key the Settings recorder saw turned into one, and the native
 * key codes the key hook watches for its release. Pure.
 */
import type { Platform } from "./platform.ts";

export const DEFAULT_HOTKEY = "Alt+Space";

export type Modifier = "Control" | "Alt" | "Shift" | "Command" | "Super";
const MODIFIER_ORDER: Modifier[] = ["Control", "Alt", "Shift", "Command", "Super"];

/** Main keys the recorder accepts: letters, digits, Space, F1–F24 and the punctuation keys. */
const PUNCT: Record<string, string> = {
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
};

/** libuiohook's key codes (uiohook-napi's `UiohookKey`), copied so this file stays pure. */
const HOOK_KEY: Record<string, number> = {
  Space: 0x0039,
  A: 0x001e, B: 0x0030, C: 0x002e, D: 0x0020, E: 0x0012, F: 0x0021, G: 0x0022, H: 0x0023, I: 0x0017, J: 0x0024, K: 0x0025, L: 0x0026, M: 0x0032,
  N: 0x0031, O: 0x0018, P: 0x0019, Q: 0x0010, R: 0x0013, S: 0x001f, T: 0x0014, U: 0x0016, V: 0x002f, W: 0x0011, X: 0x002d, Y: 0x0015, Z: 0x002c,
  "0": 0x000b, "1": 0x0002, "2": 0x0003, "3": 0x0004, "4": 0x0005, "5": 0x0006, "6": 0x0007, "7": 0x0008, "8": 0x0009, "9": 0x000a,
  F1: 0x003b, F2: 0x003c, F3: 0x003d, F4: 0x003e, F5: 0x003f, F6: 0x0040, F7: 0x0041, F8: 0x0042, F9: 0x0043, F10: 0x0044, F11: 0x0057, F12: 0x0058,
  F13: 0x005b, F14: 0x005c, F15: 0x005d, F16: 0x0063, F17: 0x0064, F18: 0x0065, F19: 0x0066, F20: 0x0067, F21: 0x0068, F22: 0x0069, F23: 0x006a, F24: 0x006b,
  "`": 0x0029, "-": 0x000c, "=": 0x000d, "[": 0x001a, "]": 0x001b, "\\": 0x002b, ";": 0x0027, "'": 0x0028, ",": 0x0033, ".": 0x0034, "/": 0x0035,
};
const HOOK_MOD: Record<Modifier, number[]> = {
  Control: [0x001d, 0x0e1d],
  Alt: [0x0038, 0x0e38],
  Shift: [0x002a, 0x0036],
  Command: [0x0e5b, 0x0e5c],
  Super: [0x0e5b, 0x0e5c],
};
export const HOOK_ESCAPE = 0x0001;

export type Hotkey = { modifiers: Modifier[]; key: string };

const MOD_ALIASES: Record<string, Modifier> = {
  control: "Control", ctrl: "Control",
  alt: "Alt", option: "Alt",
  shift: "Shift",
  command: "Command", cmd: "Command",
  super: "Super", meta: "Super",
};

const isFKey = (k: string) => /^F([1-9]|1\d|2[0-4])$/.test(k);

/** An accelerator string as parts; null when it is not one the client registers. */
export function parseHotkey(acc: unknown): Hotkey | null {
  if (typeof acc !== "string" || acc.length > 64) return null;
  const parts = acc.split("+").map((p) => p.trim());
  if (parts.some((p) => !p)) return null;
  const key = parts.pop()!;
  const mods = new Set<Modifier>();
  for (const p of parts) {
    const m = MOD_ALIASES[p.toLowerCase()];
    if (!m) return null;
    mods.add(m);
  }
  const k = key.length === 1 ? key.toUpperCase() : key[0]!.toUpperCase() + key.slice(1);
  if (!(k in HOOK_KEY)) return null;
  // A plain letter or Space would take the key from every app: a modifier is needed, except for F keys.
  if (mods.size === 0 && !isFKey(k)) return null;
  return { modifiers: MODIFIER_ORDER.filter((m) => mods.has(m)), key: k };
}

export const formatHotkey = (h: Hotkey) => [...h.modifiers, h.key].join("+");

/** The key as the hints show it: "⌥ Space", "⌃⇧ K" on macOS; "Alt Space", "Ctrl Shift K" elsewhere. */
export function hotkeyLabel(platform: Platform, acc: string = DEFAULT_HOTKEY): string {
  const h = parseHotkey(acc) ?? parseHotkey(DEFAULT_HOTKEY)!;
  if (platform === "darwin") {
    const sym: Record<Modifier, string> = { Control: "⌃", Alt: "⌥", Shift: "⇧", Command: "⌘", Super: "⌘" };
    const mods = h.modifiers.map((m) => sym[m]).join("");
    return mods ? `${mods} ${h.key}` : h.key;
  }
  const word: Record<Modifier, string> = { Control: "Ctrl", Alt: "Alt", Shift: "Shift", Command: "Win", Super: "Win" };
  return [...h.modifiers.map((m) => word[m]), h.key].join(" ");
}

export type KeyEventLike = { code: string; key?: string; altKey: boolean; ctrlKey: boolean; shiftKey: boolean; metaKey: boolean };
export type RecordResult = { ok: true; accelerator: string } | { ok: false; reason: "modifier-only" | "needs-modifier" | "unsupported" };

/** What the Settings recorder makes of one keydown. `code` is the physical key (KeyA, Digit1, Space, F5). */
export function hotkeyFromEvent(e: KeyEventLike, platform: Platform): RecordResult {
  if (/^(Shift|Control|Alt|Meta|OS)(Left|Right)?$/.test(e.code)) return { ok: false, reason: "modifier-only" };
  let key: string | undefined;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  else if (e.code === "Space") key = "Space";
  else if (isFKey(e.code)) key = e.code;
  else if (e.code in PUNCT) key = PUNCT[e.code];
  if (!key) return { ok: false, reason: "unsupported" };
  const mods: Modifier[] = [];
  if (e.ctrlKey) mods.push("Control");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push(platform === "darwin" ? "Command" : "Super");
  if (mods.length === 0 && !isFKey(key)) return { ok: false, reason: "needs-modifier" };
  return { ok: true, accelerator: formatHotkey({ modifiers: MODIFIER_ORDER.filter((m) => mods.includes(m)), key }) };
}

/** The native key codes of the key and of its modifiers (either side), for the hook's key-up. */
export function hookCodes(acc: string): { key: number; modifiers: number[] } | null {
  const h = parseHotkey(acc);
  if (!h) return null;
  return { key: HOOK_KEY[h.key]!, modifiers: h.modifiers.flatMap((m) => HOOK_MOD[m]) };
}
