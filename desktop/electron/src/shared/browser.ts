/**
 * The client's own browser (docs/browser.md#in-the-client), its pure rules: how its pages name
 * themselves, what an address typed in its bar means, and what the bar draws. No Electron:
 * src/main/browser/ applies them.
 */
import type { Platform } from "./platform.ts";

export type Identity = { userAgent: string; metadata: { brands: Brand[]; fullVersionList: Brand[]; platform: string; platformVersion: string; architecture: string; bitness: string; model: string; mobile: boolean; wow64: boolean } };
type Brand = { brand: string; version: string };

const SYSTEM: Record<Platform, { ua: string; name: string }> = {
  darwin: { ua: "Macintosh; Intel Mac OS X 10_15_7", name: "macOS" },
  win32: { ua: "Windows NT 10.0; Win64; x64", name: "Windows" },
  linux: { ua: "X11; Linux x86_64", name: "Linux" },
};

/** Its pages say Chrome, of the Chromium version they really run on: sites serve an unknown browser less, or nothing. */
export function chromeIdentity(o: { chrome: string; platform: Platform; systemVersion: string; arch: string }): Identity {
  const major = o.chrome.split(".")[0] ?? "";
  const system = SYSTEM[o.platform];
  const brands = (version: string, other: string): Brand[] => [{ brand: "Chromium", version }, { brand: "Google Chrome", version }, { brand: "Not:A-Brand", version: other }];
  return {
    userAgent: `Mozilla/5.0 (${system.ua}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    metadata: { brands: brands(major, "8"), fullVersionList: brands(o.chrome, "8.0.0.0"), platform: system.name, platformVersion: o.systemVersion, architecture: o.arch.startsWith("arm") ? "arm" : "x86", bitness: "64", model: "", mobile: false, wow64: false },
  };
}

const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])(:\d+)?(\/|$)/i;

/** What is typed in the bar: an address, or words to search for. Null for nothing, or a scheme that is not the web's. */
export function typedAddress(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return parsed(s);
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s)) return null;
  if (LOOPBACK.test(s)) return parsed(`http://${s}`);
  if (!/\s/.test(s) && /^[^/?#]+\.[^/?#.\d][^/?#.]*(:\d+)?([/?#]|$)/.test(s)) return parsed(`https://${s}`);
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

function parsed(s: string): string | null {
  try {
    return new URL(s).href;
  } catch {
    return null;
  }
}

/** An account's own cookies and storage; the unnamed one is what the person browses with. Never a Space's session. */
export const browserPartition = (account: string): string => `persist:browser${account ? `-${account}` : ""}`;

/** Whether an engine's `account` may name a partition. */
export const isAccount = (raw: unknown): raw is string => typeof raw === "string" && /^[a-z0-9-]{0,40}$/.test(raw);

export type BrowserTab = { id: number; title: string };
/** One profile's tabs, or one agent's task with every page it opened (`who` has it, and in which profile). */
export type BrowserSpace = { id: string; name: string; who?: "agent" | "person"; profile?: string; /** Agents work in this profile when they name none. */ agents?: boolean };
export type BrowserView = {
  spaces: BrowserSpace[];
  /** The space on show; `tabs` are its own only. */
  space: string;
  /** A profile just made or being renamed: its name is typed in the bar. */
  naming?: string;
  tabs: BrowserTab[];
  active: number;
  url: string;
  loading: boolean;
  back: boolean;
  forward: boolean;
  /** The strip under the bar, when the tab on show is a task's. */
  task?: { who: "agent" | "person"; name: string; reason: string };
  /** This system's Chrome can be read ("Import from Chrome"). */
  imports: boolean;
  dark: boolean;
  words: Record<"import" | "newProfile" | "profileName" | "profileMenu" | "forAgents" | "spaces" | "endTask" | "newTab" | "closeTab" | "back" | "forward" | "reload" | "address" | "agentHas" | "personHas" | "take" | "give", string>;
};
export type BrowserAct = { do: "go"; text: string } | { do: "tab" | "close"; id: number } | { do: "space" | "end" | "menu"; space: string } | { do: "name"; space: string; text: string } | { do: "new" | "back" | "forward" | "reload" | "take" | "give" | "import" | "newProfile" };

export const BROWSER = { view: "browser:view", act: "browser:act" } as const;
/** The bar's height, and the strip's, in the window's pixels (src/renderer/browser/index.html draws them). */
export const BAR_HEIGHT = 80;
export const STRIP_HEIGHT = 40;

export function parseAct(raw: unknown): BrowserAct | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (m.do === "go") return typeof m.text === "string" && m.text.length < 4000 ? { do: "go", text: m.text } : null;
  if (m.do === "name") return typeof m.space === "string" && typeof m.text === "string" ? { do: "name", space: m.space, text: m.text.slice(0, 200) } : null;
  if (m.do === "space" || m.do === "end" || m.do === "menu") return typeof m.space === "string" ? { do: m.do, space: m.space } : null;
  if (m.do === "tab" || m.do === "close") return typeof m.id === "number" ? { do: m.do, id: m.id } : null;
  if (m.do === "new" || m.do === "back" || m.do === "forward" || m.do === "reload" || m.do === "take" || m.do === "give" || m.do === "import" || m.do === "newProfile") return { do: m.do };
  return null;
}

/** A message as the Space's socket takes it, at most 1 MiB each: whole, or in parts it puts together again (src/space/browser/client.ts). */
export function messageParts(message: string, size = 250_000): string[] {
  if (message.length <= size) return [message];
  const parts: string[] = [];
  for (let i = 0; i < message.length; i += size) parts.push(JSON.stringify({ part: message.slice(i, i + size), last: i + size >= message.length }));
  return parts;
}

// ---------------------------------------------------------------- profiles (main/browser/profiles.ts)

export type BrowserProfile = { id: string; name: string };
/** `first`: the first profile's name, once changed. `agents`: undefined until one is chosen, or something is imported. */
export type BrowserKept = { first?: string; profiles: BrowserProfile[]; agents?: string; chrome?: { profile: string; sites: string[]; into: string } };

const NAME_MAX = 40;

/** What the settings hold, as far as it can be read. */
export function browserKept(raw: unknown): BrowserKept {
  const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const text = (v: unknown): v is string => typeof v === "string" && !!v;
  const profiles = (Array.isArray(m.profiles) ? m.profiles : []).flatMap((p: { id?: unknown; name?: unknown } | null) => (text(p?.id) && isAccount(p.id) && text(p.name) ? [{ id: p.id, name: p.name }] : []));
  const there = (id: unknown): id is string => id === "" || profiles.some((p) => p.id === id);
  const c = (m.chrome ?? {}) as Record<string, unknown>;
  return {
    ...(text(m.first) ? { first: m.first } : {}),
    profiles,
    ...(there(m.agents) ? { agents: m.agents } : {}),
    ...(text(c.profile) && Array.isArray(c.sites) && typeof c.into === "string" ? { chrome: { profile: c.profile, sites: c.sites.filter(text), into: c.into } } : {}),
  };
}

/** A name no other profile has: agents call one by its name. */
export function freeName(raw: string, others: readonly BrowserProfile[]): string {
  const name = raw.replace(/\s+/g, " ").trim().slice(0, NAME_MAX) || "Profile";
  const taken = (n: string) => others.some((p) => p.name === n);
  if (!taken(name)) return name;
  for (let i = 2; ; i++) if (!taken(`${name} ${i}`)) return `${name} ${i}`;
}

// ---------------------------------------------------------------- sign-ins from Chrome (main/browser/chrome-import.ts)

export type ImportProblem = "denied" | "absent" | "format" | "key" | "none";
export type ImportView = {
  profiles: { dir: string; name: string }[];
  profile: string;
  sites: { site: string; cookies: number }[];
  /** Those brought over last time: ticked again. */
  chosen: string[];
  /** The browser's profiles they can go to; `into` is the one picked, NEW_PROFILE for one of their own. */
  targets: BrowserProfile[];
  into: string;
  busy: boolean;
  problem?: ImportProblem;
  done?: string;
  dark: boolean;
  words: Record<"title" | "body" | "profile" | "into" | "intoNew" | "search" | "all" | "import" | "importing" | "cancel" | "close" | "allow" | "folder" | "empty" | ImportProblem, string>;
};
export type ImportAct = { do: "profile"; dir: string } | { do: "import"; sites: string[]; into: string } | { do: "close" | "allow" | "folder" };

/** `into` for a profile made for what is imported. No profile has this id. */
export const NEW_PROFILE = "new profile";

export const IMPORT = { view: "browser-import:view", act: "browser-import:act" } as const;

export function parseImportAct(raw: unknown): ImportAct | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (m.do === "close" || m.do === "allow" || m.do === "folder") return { do: m.do };
  if (m.do === "profile") return typeof m.dir === "string" ? { do: "profile", dir: m.dir } : null;
  if (m.do === "import") return Array.isArray(m.sites) && m.sites.every((s) => typeof s === "string") && typeof m.into === "string" ? { do: "import", sites: m.sites as string[], into: m.into } : null;
  return null;
}
