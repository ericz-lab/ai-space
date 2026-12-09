/**
 * The words the Develop page's Preview tab and a previewed page exchange over `postMessage`
 * (docs/develop.md#preview). Pure and small: the Fix this script (`/_space/feedback.js`, its framed
 * mode) bundles it, and so does the panel.
 *
 * The page in the frame never trusts the parent by its word. The panel asks the Space for a token of
 * the open session (owner only), which the Space binds to the panel's origin; the frame asks the
 * Space that served its script whether the token is good and which origin it belongs to
 * (`CHECK_PATH`), and from then on answers only that origin, only with that token. The panel answers
 * only the frame it made, from the origin of the address it loaded, with the same token.
 *
 * Parent → frame: `{ tag, v, type: "hello" | "pick" | "cancel" | "back" | "forward", token }`.
 * Frame → parent: `{ tag, v, type: "ready", token, url }`, `{ type: "picked", token, element }`,
 * `{ type: "cancelled", token }`, `{ type: "url", token, url }` (a same-document navigation).
 */

export const PREVIEW_TAG = "space-preview";
export const PREVIEW_VERSION = 1;

/** Where the frame checks a token, on the origin its script came from: `?token=` → `{ ok, origin }`. */
export const CHECK_PATH = "/_space/preview/check";

/** A token: 32 random bytes as base64url. */
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** At most this many elements ride on one message. */
export const PICK_MAX = 5;

/** What one picked element may carry, in characters. */
export const PICK_LIMITS = { selector: 300, tag: 40, text: 200, html: 2000, styleValue: 120, url: 2000 } as const;

/**
 * The computed styles a picked element brings: type, colour, spacing, layout and the box model.
 * Nothing else is read from the page's styles.
 */
export const PICK_STYLES = [
  "display",
  "position",
  "box-sizing",
  "width",
  "height",
  "margin",
  "padding",
  "border",
  "border-radius",
  "gap",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
  "text-align",
  "color",
  "background-color",
  "opacity",
] as const;

export type ParentType = "hello" | "pick" | "cancel" | "back" | "forward";
export type FrameType = "ready" | "picked" | "cancelled" | "url";

/** One element as the frame sends it (and the panel cleans again before keeping it). */
export type PickedElement = {
  selector: string;
  tag: string;
  text: string;
  html: string;
  rect: { x: number; y: number; w: number; h: number };
  styles: Record<string, string>;
  /** The page's address when it was picked, without credentials or secret-looking parameters. */
  url: string;
};

export type ParentMessage = { tag: typeof PREVIEW_TAG; v: typeof PREVIEW_VERSION; type: ParentType; token: string };

const PARENT_TYPES: readonly string[] = ["hello", "pick", "cancel", "back", "forward"];

/** A message from the parent, when it is one of ours with a well-formed token; anything else is null. */
export function parentMessage(raw: unknown): ParentMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (m.tag !== PREVIEW_TAG || m.v !== PREVIEW_VERSION || typeof m.type !== "string" || !PARENT_TYPES.includes(m.type)) return null;
  if (typeof m.token !== "string" || !TOKEN_RE.test(m.token)) return null;
  return { tag: PREVIEW_TAG, v: PREVIEW_VERSION, type: m.type as ParentType, token: m.token };
}

/** An http(s) origin exactly as `URL.origin` writes it, or null. */
export function originOf(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 300) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin === raw ? u.origin : null;
  } catch {
    return null;
  }
}

/** A `message` event as the checks need it. */
export type MessageLike = { source: unknown; origin: string; data: unknown };
export type Trust = { origin: string; token: string };

/**
 * The frame's side: the parent's message it acts on, or null. Only from its own parent window; a
 * `hello` is taken from any origin (its token is checked with the Space next, `trustFrom`); anything
 * else only from the origin the Space vouched for, with the token it vouched for.
 */
export function fromParent(e: MessageLike, parent: unknown, trusted: Trust | null): ParentMessage | null {
  if (e.source !== parent) return null;
  const m = parentMessage(e.data);
  if (!m) return null;
  if (m.type === "hello") return m;
  return trusted && m.token === trusted.token && e.origin === trusted.origin ? m : null;
}

/** The Space's answer to the token check, read by the frame: trust the parent only when it names the parent's very origin. */
export function trustFrom(answer: unknown, parentOrigin: string, token: string): Trust | null {
  if (!answer || typeof answer !== "object") return null;
  const said = originOf((answer as Record<string, unknown>).origin);
  return said !== null && said === parentOrigin && TOKEN_RE.test(token) ? { origin: said, token } : null;
}
