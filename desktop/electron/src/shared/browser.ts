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
/** The person's own tabs (`id` ""), or one agent's task with every page it opened. */
export type BrowserSpace = { id: string; name: string; who?: "agent" | "person" };
export type BrowserView = {
  spaces: BrowserSpace[];
  /** The space on show; `tabs` are its own only. */
  space: string;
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
  words: Record<"import" | "spaces" | "endTask" | "newTab" | "closeTab" | "back" | "forward" | "reload" | "address" | "agentHas" | "personHas" | "take" | "give", string>;
};
export type BrowserAct = { do: "go"; text: string } | { do: "tab" | "close"; id: number } | { do: "space" | "end"; space: string } | { do: "new" | "back" | "forward" | "reload" | "take" | "give" | "import" };

export const BROWSER = { view: "browser:view", act: "browser:act" } as const;
/** The bar's height, and the strip's, in the window's pixels (src/renderer/browser/index.html draws them). */
export const BAR_HEIGHT = 80;
export const STRIP_HEIGHT = 40;

export function parseAct(raw: unknown): BrowserAct | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (m.do === "go") return typeof m.text === "string" && m.text.length < 4000 ? { do: "go", text: m.text } : null;
  if (m.do === "space" || m.do === "end") return typeof m.space === "string" ? { do: m.do, space: m.space } : null;
  if (m.do === "tab" || m.do === "close") return typeof m.id === "number" ? { do: m.do, id: m.id } : null;
  if (m.do === "new" || m.do === "back" || m.do === "forward" || m.do === "reload" || m.do === "take" || m.do === "give" || m.do === "import") return { do: m.do };
  return null;
}

/** A message as the Space's socket takes it, at most 1 MiB each: whole, or in parts it puts together again (src/space/browser/client.ts). */
export function messageParts(message: string, size = 250_000): string[] {
  if (message.length <= size) return [message];
  const parts: string[] = [];
  for (let i = 0; i < message.length; i += size) parts.push(JSON.stringify({ part: message.slice(i, i + size), last: i + size >= message.length }));
  return parts;
}

// ---------------------------------------------------------------- sign-ins from Chrome (main/browser/chrome-import.ts)

export type ImportProblem = "denied" | "absent" | "format" | "key" | "none";
export type ImportView = {
  profiles: { dir: string; name: string }[];
  profile: string;
  sites: { site: string; cookies: number }[];
  /** Those brought over last time: ticked again. */
  chosen: string[];
  busy: boolean;
  problem?: ImportProblem;
  done?: string;
  dark: boolean;
  words: Record<"title" | "body" | "profile" | "search" | "all" | "import" | "importing" | "cancel" | "close" | "settings" | "folder" | "empty" | ImportProblem, string>;
};
export type ImportAct = { do: "profile"; dir: string } | { do: "import"; sites: string[] } | { do: "close" | "settings" | "folder" };

export const IMPORT = { view: "browser-import:view", act: "browser-import:act" } as const;

export function parseImportAct(raw: unknown): ImportAct | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (m.do === "close" || m.do === "settings" || m.do === "folder") return { do: m.do };
  if (m.do === "profile") return typeof m.dir === "string" ? { do: "profile", dir: m.dir } : null;
  if (m.do === "import") return Array.isArray(m.sites) && m.sites.every((s) => typeof s === "string") ? { do: "import", sites: m.sites as string[] } : null;
  return null;
}
