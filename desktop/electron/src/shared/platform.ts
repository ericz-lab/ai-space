/**
 * The few things that differ per OS in the UI. The title bar is the only visual difference:
 * macOS keeps its traffic lights with the name centred; Windows and Linux draw their own bar.
 */
export type Platform = "darwin" | "win32" | "linux";

/**
 * The capsule key as the hints spell it. Phase 2 registers the real hotkey and should hand its
 * label here (or replace this) so the hints say what the person set.
 */
export const hotkeyLabel = (platform: Platform) => (platform === "darwin" ? "⌥ Space" : "Alt Space");

export const drawsOwnTitleBar = (platform: Platform) => platform !== "darwin";

/** A link the client may hand to the system browser: http(s) and mailto only, nothing else. */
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
