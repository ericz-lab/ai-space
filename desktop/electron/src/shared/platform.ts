/**
 * The few things that differ per OS, without Electron. The title bar is the visible difference:
 * macOS keeps its traffic lights over a hidden title bar; Windows and Linux get a frameless window
 * whose controls the page draws. The menu shortcuts are written with `Mod` (Cmd on macOS, Ctrl
 * elsewhere) and mapped here.
 */
export type Platform = "darwin" | "win32" | "linux";

export const asPlatform = (p: string): Platform => (p === "darwin" || p === "win32" ? p : "linux");

export const drawsOwnTitleBar = (platform: Platform) => platform !== "darwin";

/**
 * A shortcut as the menus write it (`Mod+Shift+H`, `Mod+Alt+Left`) as Electron's accelerator for
 * this system: `Mod` is Cmd on macOS and Ctrl elsewhere, `Alt` is Option on macOS.
 */
export function accelerator(shortcut: string, platform: Platform): string {
  return shortcut
    .split("+")
    .map((part) => (part === "Mod" ? (platform === "darwin" ? "Command" : "Control") : part === "Alt" && platform === "darwin" ? "Option" : part))
    .join("+");
}

/** A shortcut as a tooltip shows it: ⇧⌘H on macOS, Ctrl+Shift+H elsewhere. */
export function shortcutLabel(shortcut: string, platform: Platform): string {
  const parts = shortcut.split("+");
  const key = parts.pop() ?? "";
  const keyLabel = key === "Left" ? "←" : key === "Right" ? "→" : key === "Comma" || key === "," ? "," : key.length === 1 ? key.toUpperCase() : key;
  if (platform === "darwin") {
    const order = ["Ctrl", "Alt", "Shift", "Mod"];
    const sym: Record<string, string> = { Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Mod: "⌘" };
    return order.filter((m) => parts.includes(m)).map((m) => sym[m]).join("") + keyLabel;
  }
  const name: Record<string, string> = { Mod: "Ctrl", Ctrl: "Ctrl", Alt: "Alt", Shift: "Shift" };
  return [...parts.map((p) => name[p] ?? p), keyLabel].join("+");
}

/** A link the client may hand to the system browser: http(s) and mailto only, no credentials in it. */
export function safeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 4096) return null;
  try {
    const u = new URL(raw);
    if (u.protocol === "http:" || u.protocol === "https:") return u.username || u.password ? null : u.toString();
    if (u.protocol === "mailto:") return u.toString();
    return null;
  } catch {
    return null;
  }
}
