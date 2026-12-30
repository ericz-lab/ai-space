/**
 * The system bar over an app in the shell (docs/app-spec.md#the-system-bar): what the app's page and the
 * shell around it say to each other. The page marks its own header, `/_space/bar.js` folds it away inside
 * the shell, and the controls marked in it are drawn in the shell's bar; a press there is a press here.
 * Shared by the script (src/web/app-bar/), the Server that hands it out and the shell. Pure.
 *
 * The page asks first (`hello`) and tells nothing before a parent it may trust answers. The shell reads a
 * message only from its own frame and draws what it says as text and masks, never as markup.
 */
import { type Decoded, type Decoder, array, boolean, fail, lenient, object, oneOf, optional, refine, string } from "./decode.ts";
import { SHELL_KEYS, type ShellKey } from "./shell-keys.ts";

export const BAR_PATH = "/_space/bar.js";
/**
 * The desktop client's word on who frames a source app's page, on the page's requests for `/_space/*` scripts
 * (docs/electron-desktop.md#apps-of-other-machines). No page can put a header on a script another page loads, so
 * a shell on another site is trusted by it as an installed package's is by its session.
 */
export const SHELL_HEADER = "X-Space-Shell";
/** The shell it names, as an origin; "" without one. */
export function shellNamed(req: Request): string {
  const said = req.headers.get(SHELL_HEADER) ?? "";
  return /^https?:\/\//.test(said) && URL.canParse(said) ? new URL(said).origin : "";
}
/**
 * The name of a frame whose place draws the bar: the page reads it before its first paint, and it outlives
 * the page's own navigations. Any page may use the name; only a parent that answers and is trusted gets the controls.
 */
export const barFrameName = (theme: "light" | "dark") => `space-bar ${theme}`;
export const barTheme = (frameName: string): "light" | "dark" | null => (frameName === barFrameName("light") ? "light" : frameName === barFrameName("dark") ? "dark" : null);
const TAG = "space-bar" as const;

export const BAR_LIMITS = { items: 16, options: 24, text: 60, value: 500, icon: 12_000, href: 2000, copy: 1_000_000, reason: 200 } as const;
/**
 * How long after a press the page may ask the shell for what a browser allows only where the person clicked:
 * choosing files, copying, opening a tab. The click was in the shell's bar, so the page has no such allowance of
 * its own; the browser gives a click about as long.
 */
export const PRESS_MS = 5000;

const upTo = (max: number): Decoder<string> => refine(string, (s) => s.length <= max, `must be at most ${max} characters`);
const id = upTo(20);
const option = object({ id, label: upTo(BAR_LIMITS.text), on: optional(boolean), disabled: optional(boolean) });
const item = object({
  id,
  kind: oneOf(["button", "search", "field", "select", "tabs", "note"]),
  /** Its name, for a screen reader and as the tooltip. */
  label: upTo(BAR_LIMITS.text),
  /** The words drawn on it; none: the icon alone. */
  text: optional(upTo(BAR_LIMITS.text)),
  /** An `<svg>`, drawn as a mask in the bar's own colour. */
  icon: optional(upTo(BAR_LIMITS.icon)),
  /** Pressed, for a button that can be. */
  on: optional(boolean),
  disabled: optional(boolean),
  /** `main`: the page's main action. `back`: the way out of what is open, drawn beside the title. */
  role: optional(oneOf(["main", "back"])),
  /** A link that opens a tab: only the shell's own click may open one. */
  href: optional(upTo(BAR_LIMITS.href)),
  value: optional(upTo(BAR_LIMITS.value)),
  /** A field's example words, shown while it is empty. */
  hint: optional(upTo(BAR_LIMITS.text)),
  options: optional(array(option)),
});
export type BarOption = Decoded<typeof option>;
export type BarItem = Decoded<typeof item>;

const fromPage = object({ tag: oneOf([TAG]), type: oneOf(["hello", "items", "bye", "focus", "pick", "copy", "open", "mic", "refused", "key"]), key: optional(oneOf(SHELL_KEYS)), reason: optional(string), items: optional(array(lenient(item))), id: optional(id), accept: optional(upTo(500)), multiple: optional(boolean), text: optional(upTo(BAR_LIMITS.copy)), href: optional(upTo(BAR_LIMITS.href)) });
export type PageMessage =
  | { type: "hello" | "bye" }
  /** A press put the caret in the page: the keys belong there now. */
  | { type: "focus" }
  | { type: "items"; items: BarItem[] }
  /** Choose files for a file field; answered by `files`. */
  | { type: "pick"; id: string; accept: string; multiple: boolean }
  /** Put words on the clipboard; answered by `copied`. */
  | { type: "copy"; id: string; text: string }
  | { type: "open"; href: string }
  /** The page wants the microphone, which its frame was not given; answered by `mic` once the person did. */
  | { type: "mic"; id: string }
  /** The browser or the system refused the microphone, in the browser's own words: the shell says where the switch is. */
  | { type: "refused"; reason: string }
  /** The person pressed one of the shell's shortcuts in the page, which had no use for it. */
  | { type: "key"; key: ShellKey };
export const pageMessage = (m: PageMessage) => ({ tag: TAG, ...m });
/** What a frame's page said, or null for anything else; an item that does not read is left out. */
export function readPage(raw: unknown): PageMessage | null {
  const m = lenient(fromPage)(raw, "message");
  if (!m) return null;
  if (m.type === "pick") return m.id === undefined ? null : { type: m.type, id: m.id, accept: m.accept ?? "", multiple: m.multiple ?? false };
  if (m.type === "copy") return m.id === undefined || m.text === undefined ? null : { type: m.type, id: m.id, text: m.text };
  if (m.type === "mic") return m.id === undefined ? null : { type: m.type, id: m.id };
  if (m.type === "key") return m.key === undefined ? null : { type: m.type, key: m.key };
  if (m.type === "refused") return { type: m.type, reason: (m.reason ?? "").slice(0, BAR_LIMITS.reason) };
  // An address of the web and nothing else: it is opened by the shell's own page.
  if (m.type === "open") return m.href && /^https?:\/\//.test(m.href) ? { type: m.type, href: m.href } : null;
  if (m.type !== "items") return { type: m.type };
  const items = (m.items ?? []).flatMap((i) => (i ? [{ ...i, ...(i.options ? { options: i.options.slice(0, BAR_LIMITS.options) } : {}) }] : []));
  return { type: "items", items: items.slice(0, BAR_LIMITS.items) };
}

const file: Decoder<File> = (raw, path) => (raw instanceof File ? raw : fail(path, "must be a file"));
const fromShell = object({ tag: oneOf([TAG]), type: oneOf(["welcome", "press", "value", "enter", "files", "copied", "mic"]), mic: optional(oneOf(["ask", "own"])), frame: optional(upTo(BAR_LIMITS.text)), files: optional(array(file)), ok: optional(boolean), id: optional(id), value: optional(upTo(BAR_LIMITS.value)), lang: optional(oneOf(["en", "zh"])), theme: optional(oneOf(["light", "dark"])) });
/**
 * `ask`: the shell asks the person before this page gets the microphone. `own`: the page's frame has it, and the
 * shell only says where the switch is when it is refused. An older shell says neither.
 */
export type MicLending = "ask" | "own";
/**
 * `welcome`: this is the shell, in this language and theme; sent again when either changes. `mic`: the answer to the
 * page's; `frame` is the name of the frame beside it that lends the microphone, none when the person did not allow it.
 */
export type ShellMessage = { type: "welcome"; lang: "en" | "zh"; theme: "light" | "dark"; mic?: MicLending } | { type: "mic"; id: string; frame?: string } | { type: "press" | "enter"; id: string } | { type: "value"; id: string; value: string } | { type: "files"; id: string; files: File[] } | { type: "copied"; id: string; ok: boolean };
export const shellMessage = (m: ShellMessage) => ({ tag: TAG, ...m });
export function readShell(raw: unknown): ShellMessage | null {
  const m = lenient(fromShell)(raw, "message");
  if (!m) return null;
  if (m.type === "welcome") return m.lang && m.theme ? { type: m.type, lang: m.lang, theme: m.theme, ...(m.mic ? { mic: m.mic } : {}) } : null;
  if (m.id === undefined) return null;
  if (m.type === "value") return m.value === undefined ? null : { type: m.type, id: m.id, value: m.value };
  if (m.type === "files") return { type: m.type, id: m.id, files: m.files ?? [] };
  if (m.type === "mic") return { type: m.type, id: m.id, ...(m.frame ? { frame: m.frame } : {}) };
  if (m.type === "copied") return { type: m.type, id: m.id, ok: m.ok === true };
  return { type: m.type, id: m.id };
}

export const LOOPBACK = /^(?:localhost|.+\.localhost|127(?:\.\d+){3}|\[::1\])$/;
/** The site a host is on, as cookies see it: near enough for one's own domain; an address is its own. */
export const siteOf = (host: string) => (/^[\d.]+$/.test(host) || host.startsWith("[") ? host : host.split(".").slice(-2).join("."));

/**
 * Whether a page at `own` answers a parent at `parent`. An installed package's script names the one panel its
 * session was made for (`embedder`), a source app's the one the desktop client names; without a name, which any page of
 * its site may frame, it goes by the site.
 */
export function trustsParent(own: string, parent: string, embedder: string | null): boolean {
  if (embedder) return parent === embedder;
  if (!URL.canParse(own) || !URL.canParse(parent)) return false;
  const a = new URL(own), b = new URL(parent);
  if (LOOPBACK.test(a.hostname) && LOOPBACK.test(b.hostname)) return true;
  return a.protocol === "https:" && b.protocol === "https:" && siteOf(a.hostname) === siteOf(b.hostname);
}

/** Where the bundle has the panel's origin put in. */
export const EMBEDDER_SLOT = "%SPACE_BAR_EMBEDDER%";

/** The script for a page framed by `embedder`; null: the shell the desktop client names, else whoever its site allows. */
export async function barResponse(req: Request, script: () => Promise<string>, embedder: string | null): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const js = (await script()).replaceAll(EMBEDDER_SLOT, embedder === null ? shellNamed(req) : URL.canParse(embedder) ? new URL(embedder).origin : "");
  return new Response(req.method === "HEAD" ? null : js, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}
