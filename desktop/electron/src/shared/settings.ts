/**
 * The client's own preferences (Settings › Desktop Client; the panel's own settings, its theme
 * included, stay the panel's), one JSON file next to the saved Spaces
 * (`desktop-settings.json`; src/main/paths.ts). A typed schema with defaults and parsing that never
 * throws: a missing or wrong field falls back to its default and the rest is kept. `features` holds
 * each later feature's own values by its name, kept verbatim, so a feature this build does not know
 * keeps what it saved. No Electron here.
 */
export const SETTINGS_VERSION = 1;

export type UiLanguage = "system" | "zh" | "en";
export type Appearance = "system" | "light" | "dark";

export type Settings = {
  version: number;
  /** The icon in the menu bar (macOS) or the tray (Windows, Linux). */
  menuBar: boolean;
  launchAtLogin: boolean;
  language: UiLanguage;
  appearance: Appearance;
  /** The client's settings section shown last (src/shared/client-settings.ts; the name is the one Preferences gave it). */
  preferencesSection: string;
  /** Each feature's own values, by feature name. */
  features: Record<string, unknown>;
};

export const DEFAULTS: Settings = {
  version: SETTINGS_VERSION,
  menuBar: true,
  launchAtLogin: false,
  language: "system",
  appearance: "system",
  preferencesSection: "general",
  features: {},
};

const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => (typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Settings from the file's text (or nothing): never throws, every field checked on its own. */
export function parseSettings(text: string | undefined | null): Settings {
  let raw: unknown;
  try {
    raw = text ? JSON.parse(text) : {};
  } catch {
    raw = {};
  }
  const o = isObj(raw) ? raw : {};
  return {
    version: SETTINGS_VERSION,
    menuBar: bool(o.menuBar, DEFAULTS.menuBar),
    launchAtLogin: bool(o.launchAtLogin, DEFAULTS.launchAtLogin),
    language: oneOf(o.language, ["system", "zh", "en"], DEFAULTS.language),
    appearance: oneOf(o.appearance, ["system", "light", "dark"], DEFAULTS.appearance),
    preferencesSection: typeof o.preferencesSection === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(o.preferencesSection) ? o.preferencesSection : DEFAULTS.preferencesSection,
    features: isObj(o.features) ? o.features : {},
  };
}

/** The fields a page may change, one or more at a time. */
export const PATCHABLE = ["menuBar", "launchAtLogin", "language", "appearance", "preferencesSection"] as const;
export type SettingsPatch = Partial<Pick<Settings, (typeof PATCHABLE)[number]>>;

/** The settings with the patch applied, or null when the patch names another field or a value the schema refuses. */
export function applyPatch(s: Settings, patch: unknown): Settings | null {
  if (!isObj(patch)) return null;
  const keys = Object.keys(patch);
  if (keys.length === 0 || keys.some((k) => !(PATCHABLE as readonly string[]).includes(k))) return null;
  const merged = parseSettings(JSON.stringify({ ...s, ...patch }));
  for (const k of keys) if (JSON.stringify(merged[k as keyof Settings]) !== JSON.stringify(patch[k])) return null;
  return merged;
}

export const serializeSettings = (s: Settings) => `${JSON.stringify(s, null, 2)}\n`;

/** The UI's languages in order of preference: the person's choice, else the system's. */
export const uiLanguages = (s: Pick<Settings, "language">, system: readonly string[]) => (s.language === "system" ? [...system] : [s.language]);
