/**
 * What Settings › Voice reads of the voice feature (src/main/features/voice.ts) and the calls it
 * makes: types only, shared by the main process and the window's page (src/renderer/shell/Voice.tsx).
 */
import type { VoicePatch, VoiceSettings } from "./dictation.ts";
import type { HoldKeyId } from "./hold-key.ts";
import type { Result } from "./ipc.ts";
import type { KeyMechanism, KeySession } from "./key-modes.ts";

/** The native key hook (src/main/voice-keys.ts). */
export type HookStatus =
  | { state: "running" }
  | { state: "off" }
  | { state: "unavailable"; reason: "load-failed" | "permission" | "wayland" | "start-failed"; detail?: string };

/** The system's permissions voice needs (src/main/voice-system.ts). */
export type Grant = "granted" | "denied" | "not-determined" | "restricted" | "unknown";
export type Permissions = { accessibility?: Grant; microphone?: Grant; screen?: Grant };
export type PermissionKind = "accessibility" | "microphone" | "screen";

/** What Settings › Voice draws (`features.voice` of the window's state). */
export type VoiceView = {
  settings: VoiceSettings;
  keys: { dictation: { id: HoldKeyId; label: string }[]; notes: { id: HoldKeyId; label: string }[] };
  clash: boolean;
  hook: HookStatus;
  wayland: boolean;
  /** How the keys reach the client on this desktop, and why (src/shared/key-modes.ts). */
  session: KeySession;
  mode: KeyMechanism;
  /** The commands to bind where a key cannot be held (Wayland without the portal's shortcuts, or any desktop shortcut). */
  dictateCommand: string;
  noteCommand: string;
  /** When each key was last seen pressed (Settings' first-use check), ms since the epoch. */
  seen: { dictation?: number; notes?: number };
  /** Windows: this layout's Right Alt is AltGr (Left Ctrl + Right Alt). */
  altGr: boolean;
  /** Windows: an app running as administrator is in front: no key reaches the hook. */
  elevated?: string;
  permissions: Permissions;
  space?: string;
  targets: { state: "idle" | "loading" | "ok" | "failed"; list: { id: string; title: string; image: boolean }[]; error?: string; chosen?: string };
  trial: { phase: "idle" | "listening" | "working" | "done"; text?: string; error?: string };
};

declare module "./ipc.ts" {
  interface Invokes {
    "voice.set": (patch: VoicePatch) => Result<VoiceSettings>;
    /** Opens the system's settings pane for a permission (`open`; on macOS with the permission helper where it takes a dropped app), or shows the system's prompt (`ask`). */
    "voice.permission": (kind: PermissionKind, action: "open" | "ask") => Result<true>;
    "voice.try": (action: "start" | "stop") => Result<true>;
    "voice.targets": () => Result<true>;
    /** Wayland: ask the portal again (`retry`), or open the system's page of this app's shortcuts (`configure`). */
    "voice.portal": (action: "retry" | "configure") => Result<true>;
  }
}
