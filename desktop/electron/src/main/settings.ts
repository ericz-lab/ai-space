/**
 * The client's settings: one JSON file in Electron's `userData` folder (`settings.json`), a typed
 * schema with defaults, and parsing that never throws: a field that is missing, of the wrong type
 * or from a newer or older version falls back to its default and the rest is kept. The device
 * credential is stored only as the bytes `safeStorage` encrypted (base64), never in clear text.
 * No Electron here: the file access and the encryption are injected (settings-store in index.ts).
 */
import { DEFAULT_HOTKEY, parseHotkey } from "../shared/keys.ts";
import type { PressMode } from "../shared/key-machine.ts";

export const SETTINGS_VERSION = 1;

export type UiLanguage = "system" | "zh" | "en";
export type ThemeChoice = "system" | "light" | "dark";
/** "ui": the language the client is shown in; else a code the providers all take (docs/speech.md#languages). */
export type SpeechLanguage = "ui" | "zh" | "en" | "ja" | "ko";

export type SpaceChoice =
  | { kind: "local" }
  /** `credential`: the device credential as `safeStorage` encrypted it, base64; absent = none. */
  | { kind: "remote"; url: string; credential?: string };

export type Settings = {
  version: number;
  launchAtLogin: boolean;
  language: UiLanguage;
  /** Keep running in the tray / menu bar when the window is closed. */
  keepInTray: boolean;
  hotkey: string;
  pressMode: PressMode;
  /** 说完先给我看一眼再做: show the words before sending them. */
  reviewBeforeSend: boolean;
  /** The microphone's deviceId as the capsule's page lists it; "" = the system's default. */
  microphone: string;
  speechLanguage: SpeechLanguage;
  theme: ThemeChoice;
  space: SpaceChoice;
};

export const DEFAULTS: Settings = {
  version: SETTINGS_VERSION,
  launchAtLogin: false,
  language: "system",
  keepInTray: true,
  hotkey: DEFAULT_HOTKEY,
  pressMode: "hold",
  reviewBeforeSend: false,
  microphone: "",
  speechLanguage: "ui",
  theme: "system",
  space: { kind: "local" },
};

const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => (typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

/**
 * A remote Space's address as the client accepts it: https, or http only to this machine
 * (loopback), no credentials or query in it. Returns the normalized base URL or a reason.
 */
export function checkRemoteUrl(raw: unknown): { ok: true; url: string } | { ok: false; reason: "invalid" | "https-required" } {
  if (typeof raw !== "string" || raw.length > 2048) return { ok: false, reason: "invalid" };
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (u.username || u.password || u.search || u.hash) return { ok: false, reason: "invalid" };
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  if (u.protocol === "http:" && !loopback) return { ok: false, reason: "https-required" };
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, reason: "invalid" };
  return { ok: true, url: `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}` };
}

/** A device credential as `space auth device-add` prints it. */
export const isDeviceCredential = (v: unknown): v is string => typeof v === "string" && /^spd_[A-Za-z0-9_-]{16,256}$/.test(v.trim());

function parseSpace(v: unknown): SpaceChoice {
  if (!v || typeof v !== "object") return { kind: "local" };
  const o = v as Record<string, unknown>;
  if (o.kind !== "remote") return { kind: "local" };
  const url = checkRemoteUrl(o.url);
  if (!url.ok) return { kind: "local" };
  return { kind: "remote", url: url.url, ...(typeof o.credential === "string" && /^[A-Za-z0-9+/=]{1,8192}$/.test(o.credential) ? { credential: o.credential } : {}) };
}

/** Settings from the file's text (or nothing): never throws, every field checked on its own. */
export function parseSettings(text: string | undefined | null): Settings {
  let raw: unknown;
  try {
    raw = text ? JSON.parse(text) : {};
  } catch {
    raw = {};
  }
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    version: SETTINGS_VERSION,
    launchAtLogin: bool(o.launchAtLogin, DEFAULTS.launchAtLogin),
    language: oneOf(o.language, ["system", "zh", "en"], DEFAULTS.language),
    keepInTray: bool(o.keepInTray, DEFAULTS.keepInTray),
    hotkey: typeof o.hotkey === "string" && parseHotkey(o.hotkey) ? o.hotkey : DEFAULTS.hotkey,
    pressMode: oneOf(o.pressMode, ["hold", "toggle"], DEFAULTS.pressMode),
    reviewBeforeSend: bool(o.reviewBeforeSend, DEFAULTS.reviewBeforeSend),
    microphone: typeof o.microphone === "string" && o.microphone.length <= 512 ? o.microphone : DEFAULTS.microphone,
    speechLanguage: oneOf(o.speechLanguage, ["ui", "zh", "en", "ja", "ko"], DEFAULTS.speechLanguage),
    theme: oneOf(o.theme, ["system", "light", "dark"], DEFAULTS.theme),
    space: parseSpace(o.space),
  };
}

/** The settings a renderer may change, one field at a time (checked like the file). */
export type SettingsPatch = Partial<Pick<Settings, "launchAtLogin" | "language" | "keepInTray" | "hotkey" | "pressMode" | "reviewBeforeSend" | "microphone" | "speechLanguage" | "theme">>;

export function applyPatch(s: Settings, patch: unknown): Settings | null {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  const keys = Object.keys(patch);
  const allowed = ["launchAtLogin", "language", "keepInTray", "hotkey", "pressMode", "reviewBeforeSend", "microphone", "speechLanguage", "theme"];
  if (keys.length === 0 || keys.some((k) => !allowed.includes(k))) return null;
  const merged = parseSettings(JSON.stringify({ ...s, ...(patch as object) }));
  // A value the parser replaced with its default was not a valid value: refuse the patch.
  for (const k of keys) if (JSON.stringify(merged[k as keyof Settings]) !== JSON.stringify((patch as Record<string, unknown>)[k])) return null;
  return merged;
}

export const serializeSettings = (s: Settings) => `${JSON.stringify(s, null, 2)}\n`;

/** The language the speech route gets: a code, from the choice and the UI's language. */
export const speechLanguageOf = (s: Pick<Settings, "speechLanguage">, ui: "zh" | "en") => (s.speechLanguage === "ui" ? ui : s.speechLanguage);

/** Preferred UI languages: the person's choice, else the OS's. */
export const uiLanguages = (s: Pick<Settings, "language">, system: string[]) => (s.language === "system" ? system : [s.language]);

export type SettingsIo = { read: () => Promise<string | undefined>; write: (text: string) => Promise<void> };

/** The settings in memory and on disk; every change is written at once (atomically by the io). */
export class SettingsStore {
  private s: Settings = DEFAULTS;
  private readonly listeners = new Set<(s: Settings, prev: Settings) => void>();
  constructor(private readonly io: SettingsIo) {}

  async load(): Promise<Settings> {
    this.s = parseSettings(await this.io.read().catch(() => undefined));
    return this.s;
  }
  get(): Settings {
    return this.s;
  }
  async set(next: Settings): Promise<void> {
    const prev = this.s;
    this.s = next;
    await this.io.write(serializeSettings(next));
    for (const l of this.listeners) l(next, prev);
  }
  onChange(fn: (s: Settings, prev: Settings) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
