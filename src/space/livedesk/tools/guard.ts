/**
 * What the tools refuse to touch (docs/livedesk.md#interrupts-and-safety).
 *
 * - The deny list: before input or an accessibility action, the frontmost app is checked against
 *   `SPACE_LIVEDESK_DENY_APPS` (names or bundle ids, case-insensitive). A denied app gets nothing; the
 *   model is told to hand the step to the person.
 * - Secret fields: text is never typed or set into a password field when the host can tell that the
 *   focused (or target) element is one (`checkFocus`).
 */
import { AxError, type DeskHost } from "../types.ts";

export const offLimits = (app: string) => `${app} is off limits; ask the person to do this step`;

/**
 * Added to every result that says something did not take: in the first real voice session (2026-12-16)
 * a global shortcut sent to one app did nothing, and the model told the person it was "a permission
 * limit", which nothing had said.
 */
export const NO_GUESS = "Do not guess at a reason, and do not tell the person it is a permission problem unless a result says NO_PERMISSION";

export const secureRefusal = "the focused field is a password field; ask the person to type it themself";

/** Whether an app (by name or bundle id) is on the deny list. */
export function isDenied(app: { app: string; bundle?: string }, denyApps: string[]): boolean {
  const names = new Set(denyApps.map((d) => d.trim().toLowerCase()).filter(Boolean));
  return names.has(app.app.trim().toLowerCase()) || (app.bundle !== undefined && names.has(app.bundle.trim().toLowerCase()));
}

/** The model is told this when the host cannot say which app is in front: retrying would not help. */
const frontUnknown = (why: string) =>
  `the system could not tell which app is in front (${why}), so nothing was sent. This is not something to retry: stop and tell the person`;

/**
 * Null when the frontmost app may be acted on, else the error text for the model. A host that cannot
 * say which app is in front fails closed: input that may land in a password manager is not sent.
 */
export async function checkFront(host: DeskHost, denyApps: string[]): Promise<string | null> {
  let front: Awaited<ReturnType<DeskHost["frontmostApp"]>>;
  try {
    front = await host.frontmostApp();
  } catch (e) {
    return frontUnknown(e instanceof Error ? e.message : String(e));
  }
  return isDenied(front, denyApps) ? offLimits(front.app) : null;
}

/** macOS `AXSecureTextField`, AT-SPI `password text`. */
export function isSecureRole(role: string): boolean {
  return /secure|password/i.test(role);
}

/** The model is told this when the focus cannot be checked although the host reads accessibility. */
export const focusUnknown = "accessibility was refused just now, so it cannot be told whether the focused field is a password field; nothing was typed. Ask the person to check the Accessibility grant, or to type it themself";

/**
 * Null when text may be typed into whatever has the focus, else the error text for the model. Asks the
 * host's cheap focused query (`axFocused`), not a snapshot: one before every `type` line would be slow
 * and push the model's own snapshots out of the host's last four.
 *
 * - A password field (`secure`, or a secure or password role): refused.
 * - A host without accessibility (`ax` false: Wayland without AT-SPI, no grant from the start): typing is
 *   allowed, there is nothing to ask; the deny list still applies (`checkFront`).
 * - A host that reads accessibility but now answers NO_PERMISSION (the grant was taken away): refused,
 *   failing closed, since a password field can no longer be told.
 * - Any other failure (an app that does not answer, nothing focused): allowed; the field is unknown,
 *   not known to be secret.
 */
export async function checkFocus(host: DeskHost): Promise<string | null> {
  if (!host.ax) return null;
  try {
    const f = await host.axFocused();
    return f && (f.secure || isSecureRole(f.role)) ? secureRefusal : null;
  } catch (e) {
    return e instanceof AxError && e.code === "NO_PERMISSION" ? focusUnknown : null;
  }
}

/** The model is told this when the target app's focused field cannot be asked at all. */
const focusInUnknown = "it cannot be told here whether the focused field of that app is a password field, so nothing was typed in the background. Use ui_act setValue on the field, or ask the person to type it";

/**
 * As `checkFocus`, for text typed into one app in the background: that app's own focused element (it
 * need not be the app in front, whose focus is the person's). A host that reads accessibility but cannot
 * ask one app (`axFocusedIn` answers UNSUPPORTED) fails closed.
 */
export async function checkFocusIn(host: DeskHost, pid: number): Promise<string | null> {
  if (!host.ax) return null;
  try {
    const f = await host.axFocusedIn(pid);
    return f && (f.secure || isSecureRole(f.role)) ? secureRefusal : null;
  } catch (e) {
    if (!(e instanceof AxError)) return null;
    return e.code === "NO_PERMISSION" ? focusUnknown : e.code === "UNSUPPORTED" ? focusInUnknown : null;
  }
}

// ───────────── the irreversible gate's words (docs/livedesk.md#irreversible-steps) ─────────────

const IRREVERSIBLE_EN = ["post", "repost", "publish", "send", "submit", "delete", "remove", "discard", "erase", "pay", "purchase", "buy", "checkout", "order", "transfer", "tweet", "reply", "share", "confirm", "unsubscribe", "deactivate"];
const IRREVERSIBLE_ZH = ["发布", "发送", "发帖", "发表", "推文", "删除", "移除", "丢弃", "提交", "支付", "付款", "购买", "下单", "转账", "回复", "分享", "确认"];
export const IRREVERSIBLE_RE = new RegExp(`\\b(${IRREVERSIBLE_EN.join("|")})(ed|s|ing)?\\b|${IRREVERSIBLE_ZH.join("|")}`, "i");

/** Words in a name that make it the place for content, not the act: "Post compose box", "回复输入框". */
const FIELD_WORDS = /\b(box|field|area|input|editor|composer|compose|textbox|text|placeholder|draft|tab|tabs|count|counts)\b|框|栏|输入|草稿/i;
const PUBLISH_EN_RE = new RegExp(`^(${IRREVERSIBLE_EN.join("|")})(\\s|$)`, "i");
const PUBLISH_ZH_RE = new RegExp(`^(${IRREVERSIBLE_ZH.join("|")})`);

/**
 * The verb when a control's name says it does something irreversible: the name is the verb itself ("Post",
 * "发布"), or starts with it and is short ("Post all", "Delete post", "Reply to Anna", "发布推文"), and holds
 * no word of a field ("Post compose box"). Not a name that merely contains one ("Show 175 posts", "posted",
 * "Posts", "0 Likes. Like"). Compatibility forms, case and punctuation aside.
 */
export function publishVerb(name: string): string | undefined {
  const t = name
    .normalize("NFKC")
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t || FIELD_WORDS.test(t)) return undefined;
  const en = PUBLISH_EN_RE.exec(t);
  if (en && t.split(" ").length <= 4) return en[1]?.toLowerCase();
  const zh = PUBLISH_ZH_RE.exec(t);
  if (zh && [...t].length <= 8) return zh[1];
  return undefined;
}

/** What an irreversible verb does. "confirm" and "submit" (确认, 提交) say nothing of it, so they have no kind. */
export type ActKind = "out" | "delete" | "pay" | "leave";
const KINDS: Record<ActKind, string[]> = {
  out: ["post", "repost", "publish", "send", "tweet", "reply", "share", "发布", "发送", "发帖", "发表", "推文", "回复", "分享"],
  delete: ["delete", "remove", "discard", "erase", "删除", "移除", "丢弃"],
  pay: ["pay", "purchase", "buy", "checkout", "order", "transfer", "支付", "付款", "购买", "下单", "转账"],
  leave: ["unsubscribe", "deactivate"],
};
/** Verbs that are also names of things ("Delete this post?", "这条推文要删除吗？"): in a question they count only when no other verb does. */
const ALSO_NOUNS = new Set(["post", "tweet", "reply", "order", "share", "transfer", "推文", "回复"]);
export const kindOf = (verb: string): ActKind | undefined => (Object.keys(KINDS) as ActKind[]).find((k) => KINDS[k].includes(verb));

const IRREVERSIBLE_ALL_RE = new RegExp(IRREVERSIBLE_RE.source, "gi");
const QUOTED_RE = /["“”「『]([^"“”」』]+)["“”」』]/g;

/** What a question's words ask about, or undefined when no verb of them says it. */
function askedKind(text: string): ActKind | undefined {
  const verbs = [...text.matchAll(IRREVERSIBLE_ALL_RE)].map((m) => (m[1] ?? m[0]).toLowerCase()).filter((v) => kindOf(v));
  const verb = verbs.find((v) => !ALSO_NOUNS.has(v)) ?? verbs[0];
  return verb ? kindOf(verb) : undefined;
}

/**
 * Whether a yes to `question` covers a click on `name` (docs/livedesk.md#irreversible-steps): the question
 * quotes that name, or asks about the same kind of act. What cannot be told apart (an act with no name or no
 * kind, a question in other words) is covered; the yes is good for one act either way.
 */
export function yesCovers(question: string, name: string | undefined): boolean {
  const verb = name ? publishVerb(name) : undefined;
  const kind = verb ? kindOf(verb) : undefined;
  if (!name || !kind) return true;
  const q = question.normalize("NFKC");
  const same = (t: string) => t.trim().toLowerCase() === name.normalize("NFKC").trim().toLowerCase();
  const quoted = [...q.matchAll(QUOTED_RE)].map((m) => m[1] ?? "");
  if (quoted.some(same)) return true;
  // The words around the quotes first: a quoted text may hold any verb.
  const asked = askedKind(q.replace(QUOTED_RE, " ")) ?? askedKind(quoted.filter((t) => publishVerb(t)).join(" "));
  return !asked || asked === kind;
}

/** The roles a publish, send or delete click lands on: anything else (a text field, static text, a group) is not the act. */
export const GATE_ROLES: ReadonlySet<string> = new Set(["button", "link", "menuitem", "menubutton", "popupbutton", "checkbox", "radiobutton", "cell"]);

