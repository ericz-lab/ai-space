import { BoardError } from "../dashboards/service.ts";
import { type Fields, isFields } from "../decode.ts";
import { isInstant } from "../orders/schedules.ts";
import { type BlockText, MAX_BLOCKS, MAX_VIEWS, MIN_VIEWS, type WidgetBlock, type WidgetViewDef, sanitizeBlock, sanitizeBlocks, sanitizeViews } from "../panel/blocks.ts";
import type { WidgetItem } from "../panel/widgets.ts";
import type { MadePayload } from "./types.ts";

/**
 * What a made widget may say (docs/dashboards.md#made-widgets). An app's payload is cleaned in silence, because
 * the app shows what is left; an agent reads the answer, so here whatever those same sanitizers (panel/blocks.ts)
 * would drop or cut is refused with the field's name. The content is data: text, numbers and links, which lead to
 * http(s) or to a place of the Space.
 */

/** The most one widget's content may hold as JSON, in bytes: every read of `/api/widgets` carries all of them. */
export const MAX_PAYLOAD_BYTES = 32 * 1024;
const MAX_ITEMS = 20;
const MAX_ITEM_TEXT = 300;
const MAX_URL = 2048;

const refuse = (why: string, status = 400): never => {
  throw new BoardError(status, why);
};
const given = (v: unknown) => v !== undefined && v !== null;

// ------------------------------------------------------------------ links

/** A place of the shell (src/web/shell/route.ts), which a phone's client opens in the app. */
const PLACE = /^\/?#\/((?:talk|app|dashboard|work|tool|settings)\/[\w.~%@:/-]{1,300}|work|all|inbox|settings)$/;

/** The link as it is kept, or null for one that leads anywhere else. */
export function madeLink(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_URL || /[\s\x00-\x1f\x7f]/.test(raw)) return null;
  const place = PLACE.exec(raw);
  if (place) return `/#/${place[1]}`;
  if (!/^https?:\/\//i.test(raw) || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  return url.username || url.password || url.href.length > MAX_URL ? null : url.href;
}

function link(o: Fields, path: string): void {
  if (given(o.url)) o.url = madeLink(o.url) ?? refuse(`${path}.url must be an http:// or https:// address, or a place in this Space such as /#/talk/ID, /#/app/NAME or /#/dashboard/ID`);
}

// ------------------------------------------------------------------ what each field must be

const TEXT = 'must be text of 1 to 160 characters, or a map of it by language such as {"en": "…", "zh": "…"}';
const NUMBER = "must be a number, or null when it is not known";
const TONE = "must be positive, negative, warning or neutral";
const WANTED: Record<string, string> = {
  label: TEXT, caption: TEXT, display: TEXT, unit: TEXT, confirm: TEXT,
  tone: TONE,
  copy: "must be text of 1 to 8000 characters",
  format: "must be number, compact, currency or percent",
  currency: "must be an ISO code of three capitals such as USD",
  decimals: "must be a whole number from 0 to 8",
  style: "must be line or bar",
  signed: "must be true or false", done: "must be true or false",
  max: "must be a number above min (left out, min is 0 and max 100)", min: "must be a number below max",
  time: "must be an instant with its offset or Z, such as 2026-12-08T09:00:00+09:00",
  value: NUMBER, v: NUMBER, to: "must be a number",
  t: "must be a date (2026-12-08) or an instant with its offset or Z",
  delta: "must be { value, format?, unit?, label?, tone? } with a number as value",
  action: 'must be { "id": "milk", "kind": "check", "label": "Done" }',
  id: "must be 1 to 128 characters of A-Z a-z 0-9 . _ : -",
  points: "must be a list of { t, v }", zones: "must be a list of { to, tone, label? }", tanks: "must be a list of 1 to 3 { label, value, max }",
};
const NUMERIC = ["format", "currency", "decimals", "unit"];
/** The fields of each block besides the ones every block may carry. */
const FIELDS: Record<WidgetBlock["type"], string[]> = {
  metric: ["value", "display", "delta", ...NUMERIC],
  trend: ["points", "style", "signed", ...NUMERIC],
  progress: ["value", "max", "display", ...NUMERIC],
  gauge: ["value", "min", "max", "display", "zones"],
  status: ["value", "time"],
  tanks: ["tanks", ...NUMERIC],
};
const COMMON = ["type", "label", "caption", "url", "tone", "copy", "action"];
/** The lists inside a block, whose entries the sanitizers drop one by one. */
const LISTS = ["points", "zones", "tanks"];

const wanted = (path: string, key: string, type?: unknown) => `${path}.${key} ${type === "status" && key === "value" ? TEXT : Object.hasOwn(WANTED, key) ? WANTED[key] : "is not a field here"}`;

/** Refuses the first field of `raw` that `kept`, its cleaned copy, does not hold as it was given. */
function refuseLost(raw: Fields, kept: object, path: string, type?: unknown): void {
  const clean: Fields = { ...kept };
  for (const [key, v] of Object.entries(raw)) {
    if (!given(v) || (v === false && clean[key] === undefined && key === "signed") || LISTS.includes(key)) continue;
    const k = clean[key];
    if (isFields(v) && isFields(k)) refuseLost(v, k, `${path}.${key}`);
    else if (v !== k) refuse(wanted(path, key, type));
  }
}

// ------------------------------------------------------------------ blocks

const isPointDate = (t: unknown) => isInstant(t) || (typeof t === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t) && isInstant(`${t}T00:00:00Z`));

function action(raw: unknown, path: string): void {
  if (!given(raw)) return;
  if (!isFields(raw)) return refuse(`${path} ${WANTED.action}`);
  if (raw.kind !== "check") refuse(`${path}.kind must be check: nothing would answer a ${raw.kind === "button" ? "button" : "control like that"}, because a made widget has no app behind it. What needs one is an app's widget`);
}

function block(raw: unknown, path: string): WidgetBlock {
  if (!isFields(raw)) return refuse(`${path} must be an object with type and label`);
  const fields = typeof raw.type === "string" && Object.hasOwn(FIELDS, raw.type) ? FIELDS[raw.type as WidgetBlock["type"]] : undefined;
  if (!fields) return refuse(`${path}.type must be one of ${Object.keys(FIELDS).join(", ")}`);
  for (const key of Object.keys(raw)) if (![...COMMON, ...fields].includes(key)) refuse(`${path}.${key} is not a field of a ${raw.type} block, which has ${[...COMMON, ...fields].join(", ")}`);
  link(raw, path);
  action(raw.action, `${path}.action`);
  if (given(raw.time) && !isInstant(raw.time)) refuse(wanted(path, "time"));
  for (const key of LISTS) {
    const list = raw[key];
    if (!given(list)) continue;
    if (!Array.isArray(list)) return refuse(wanted(path, key));
    list.forEach((x: unknown, i) => {
      const at = `${path}.${key}[${i}]`;
      if (!isFields(x)) return refuse(`${at} must be an object`);
      link(x, at);
      if (key === "points" && !isPointDate(x.t)) refuse(wanted(at, "t"));
      const kept = entry(raw, key, x) ?? refuse(key === "tanks" ? `${at} must have a label, a value (${NUMBER.replace("must be ", "")}) and a max above 0 (100 when left out)` : `${at}: ${key === "zones" ? `to must be a number, tone ${TONE}` : wanted(at, "v")}`);
      refuseLost(x, kept, at);
    });
  }
  const kept = sanitizeBlock(raw) ?? refuse(missing(raw, path));
  refuseLost(raw, kept, path, raw.type);
  for (const key of LISTS) {
    const had = raw[key], left = (kept as Fields)[key];
    if (Array.isArray(had) && Array.isArray(left) && left.length < had.length) refuse(`${path}.${key} holds at most ${left.length} entries`);
  }
  return kept;
}

/** What is left of one entry of a block's list when it is the only one. */
function entry(raw: Fields, key: string, x: Fields): object | undefined {
  const probe = { ...(key === "zones" ? { type: "gauge", value: null } : { type: raw.type }), label: "x", [key]: [x] };
  const kept = sanitizeBlock(probe) as Fields | undefined;
  const list = kept?.[key];
  return Array.isArray(list) && isFields(list[0]) ? list[0] : undefined;
}

/** Why a block of a known type was dropped whole. */
function missing(raw: Fields, path: string): string {
  if (!sanitizeBlock({ type: "status", label: raw.label, value: "x" })) return wanted(path, "label");
  const own = raw.type === "trend" ? "points" : raw.type === "tanks" ? "tanks" : "value";
  if (own === "value" && sanitizeBlock({ ...raw, min: undefined, max: undefined })) return wanted(path, given(raw.max) ? "max" : "min");
  return wanted(path, own, raw.type);
}

function blocks(raw: unknown, path: string): WidgetBlock[] {
  if (!Array.isArray(raw)) return refuse(`${path} must be a list of blocks`);
  if (raw.length > MAX_BLOCKS) refuse(`${path} holds at most ${MAX_BLOCKS} blocks`);
  const ids = new Set<string>();
  return raw.map((r: unknown, i) => {
    const b = block(r, `${path}[${i}]`);
    if (b.action && ids.has(b.action.id)) refuse(`${path}[${i}].action.id ${b.action.id} is there twice: each check needs its own`);
    if (b.action) ids.add(b.action.id);
    return b;
  });
}

function views(raw: unknown): WidgetViewDef[] {
  const size = `views must be a list of ${MIN_VIEWS} to ${MAX_VIEWS} { id, label, blocks }; for one, give blocks`;
  if (!Array.isArray(raw) || raw.length < MIN_VIEWS || raw.length > MAX_VIEWS) return refuse(size);
  const list = raw.map((v: unknown, i) => {
    const path = `views[${i}]`;
    if (!isFields(v)) return refuse(`${path} must be { id, label, blocks }`);
    for (const key of Object.keys(v)) if (!["id", "label", "blocks"].includes(key)) refuse(`${path}.${key} is not a field of a view, which has id, label, blocks`);
    const named = sanitizeBlock({ type: "status", label: v.label, value: "x" }) ?? refuse(wanted(path, "label"));
    refuseLost({ label: v.label }, { label: named.label }, path);
    const held = blocks(v.blocks, `${path}.blocks`);
    if (!held.length) refuse(`${path}.blocks must have at least one block`);
    return { ...v, blocks: held };
  });
  const kept = sanitizeViews(list);
  return kept?.length === list.length ? kept : refuse("the id of each view must be its own, 1 to 32 characters of a-z 0-9 _ -");
}

function items(raw: unknown): WidgetItem[] {
  if (!Array.isArray(raw)) return refuse("items must be a list of { text, url?, time? }");
  if (raw.length > MAX_ITEMS) refuse(`items holds at most ${MAX_ITEMS} entries`);
  return raw.map((r: unknown, i) => {
    const path = `items[${i}]`;
    if (!isFields(r)) return refuse(`${path} must be { text, url?, time? }`);
    for (const key of Object.keys(r)) if (!["text", "url", "time"].includes(key)) refuse(`${path}.${key} is not a field of an item, which has text, url, time`);
    // An empty url or time is how an app's item says it has none, and how this one is read back.
    if (r.url !== "") link(r, path);
    const text = typeof r.text === "string" ? r.text.trim() : "";
    if (!text || text.length > MAX_ITEM_TEXT) refuse(`${path}.text must be text of 1 to ${MAX_ITEM_TEXT} characters`);
    if (r.time && !isInstant(r.time)) refuse(wanted(path, "time"));
    return { text, url: typeof r.url === "string" ? r.url : "", time: typeof r.time === "string" ? r.time : "" };
  });
}

// ------------------------------------------------------------------ the whole

/**
 * What no text of a widget may hold: half a character, for which an iPhone refuses the whole answer and with it
 * every widget of the Space, and control and reordering characters, which a terminal obeys (`space widget show`)
 * and which make a text read as another one.
 */
export const unreadable = (text: string): boolean => !text.isWellFormed() || /[^\P{Cc}\n\r\t]|[\u202a-\u202e\u2066-\u2069]/u.test(text);
export const UNREADABLE = "holds a broken, control or reordering character";

/** The deepest there is: a text by language, in a tank, in a block, in a view. */
const MAX_DEPTH = 8;

/** Looks at every value before anything recurses into the content by itself (`JSON.stringify` ends at some depth with an error of its own). */
function look(v: unknown, path: string, depth = 0): void {
  if (typeof v === "string" && unreadable(v)) refuse(`${path} ${UNREADABLE}`);
  if (typeof v !== "object" || v === null) return;
  if (depth >= MAX_DEPTH) refuse(`${path} is nested too deeply`);
  const at = (key: string) => (Array.isArray(v) ? `${path}[${key}]` : path ? `${path}.${key}` : key);
  for (const [key, x] of Object.entries(v)) look(x, at(key), depth + 1);
}

const KNOWN = ["items", "blocks", "views", "asOf", "staleAfter"];

/** The content as it is kept; whatever does not pass is refused by name. */
export function checkPayload(content: unknown): MadePayload {
  if (!isFields(content)) return refuse("the content must be a JSON object with blocks, views or items");
  look(content, "");
  const json = JSON.stringify(content);
  if (Buffer.byteLength(json) > MAX_PAYLOAD_BYTES) refuse(`the content must be at most ${MAX_PAYLOAD_BYTES / 1024} KiB of JSON`, 413);
  // A copy: links are written in it as they are kept.
  const raw = structuredClone(content);
  if (Array.isArray(raw.actions) ? raw.actions.length : given(raw.actions)) refuse("actions: a made widget has no buttons and no input, because no app is behind it to answer them. A block may carry a check: " + WANTED.action!.replace("must be ", ""));
  // `ok: true` is what an app's source answers; it says nothing here.
  for (const key of Object.keys(raw)) if (![...KNOWN, "actions", "ok"].includes(key)) refuse(`${key} is not a field of the content, which has ${KNOWN.join(", ")}`);
  const out: MadePayload = {};
  if (given(raw.items)) out.items = items(raw.items);
  if (given(raw.blocks)) out.blocks = blocks(raw.blocks, "blocks");
  if (given(raw.views)) out.views = views(raw.views);
  if (!out.items && !out.blocks?.length && !out.views) refuse("the content needs blocks, views or items");
  if (given(raw.asOf)) out.asOf = isInstant(raw.asOf) ? raw.asOf : refuse("asOf must be an instant with its offset or Z, such as 2026-12-08T09:00:00+09:00: when the data was read");
  if (given(raw.staleAfter)) out.staleAfter = typeof raw.staleAfter === "number" && raw.staleAfter > 0 && Number.isFinite(raw.staleAfter * 1000) ? raw.staleAfter : refuse("staleAfter must be a number of seconds above 0");
  return out;
}

/** A kept payload read back: the same sanitizers, in silence. */
export function readPayload(json: string): MadePayload {
  const raw: unknown = JSON.parse(json);
  if (!isFields(raw)) return {};
  const kept = { blocks: sanitizeBlocks(raw.blocks), views: sanitizeViews(raw.views) };
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    ...(Array.isArray(raw.items) ? { items: raw.items.filter(isFields).map((i) => ({ text: str(i.text), url: str(i.url), time: str(i.time) })) } : {}),
    ...(kept.blocks ? { blocks: kept.blocks } : {}),
    ...(kept.views ? { views: kept.views } : {}),
    ...(typeof raw.asOf === "string" ? { asOf: raw.asOf } : {}),
    ...(typeof raw.staleAfter === "number" ? { staleAfter: raw.staleAfter } : {}),
  };
}

// ------------------------------------------------------------------ checks

function eachBlock(p: MadePayload, fn: (b: WidgetBlock) => WidgetBlock): MadePayload {
  return { ...p, ...(p.blocks ? { blocks: p.blocks.map(fn) } : {}), ...(p.views ? { views: p.views.map((v) => ({ ...v, blocks: v.blocks.map(fn) })) } : {}) };
}

/** The checks the payload declares, each with what it says of `done` itself; the same id in two views is one check. */
export function checksOf(p: MadePayload): Map<string, boolean | undefined> {
  const out = new Map<string, boolean | undefined>();
  eachBlock(p, (b) => {
    if (b.action) out.set(b.action.id, out.get(b.action.id) ?? b.action.done);
    return b;
  });
  return out;
}

/** The payload with `done: true` on the checks in `done` and on no other. */
export function withDone(p: MadePayload, done: ReadonlySet<string>): MadePayload {
  return eachBlock(p, (b) => {
    if (!b.action) return b;
    const { done: _, ...action } = b.action;
    return { ...b, action: done.has(action.id) ? { ...action, done: true } : action };
  });
}

// ------------------------------------------------------------------ the list of a widget that gave none

const plain = (t: BlockText | undefined): string => (typeof t === "string" ? t : t ? (t.en ?? Object.values(t)[0] ?? "") : "");

/** A block's value in a few words; empty when there is none. */
function said(b: WidgetBlock): string {
  if (b.type === "status") return plain(b.value);
  if (b.type === "tanks") return b.tanks.map((k) => `${plain(k.label)} ${plain(k.display) || (k.value === null ? "" : `${Math.round((k.value / k.max) * 100)}%`)}`.trim()).join(", ");
  if (b.type !== "trend" && b.display) return plain(b.display);
  const value = b.type === "trend" ? (b.points.findLast((p) => p.v !== null)?.v ?? null) : b.value;
  if (value === null) return "";
  const n: { format?: string; currency?: string; decimals?: number; unit?: BlockText } = b.type === "gauge" ? {} : b;
  const digits = n.decimals === undefined ? { maximumFractionDigits: 2 } : { minimumFractionDigits: n.decimals, maximumFractionDigits: n.decimals };
  const number = (v: number) => new Intl.NumberFormat("en", { ...digits, ...(n.format === "currency" ? { style: "currency" as const, currency: n.currency ?? "USD" } : n.format === "compact" ? { notation: "compact" as const } : {}) }).format(v);
  const unit = n.format === "percent" ? "%" : n.unit ? ` ${plain(n.unit)}` : "";
  return `${number(value)}${b.type === "progress" && n.format !== "percent" ? ` / ${number(b.max)}` : ""}${unit}`;
}

/** The blocks as plain lines, for a client or a peer that knows no blocks (docs/app-spec.md#blocks-a-state-card-instead-of-a-list). */
export const itemsOf = (list: WidgetBlock[]): WidgetItem[] =>
  list.map((b) => ({ text: [plain(b.label), said(b)].filter(Boolean).join(" · "), url: b.url ?? "", time: (b.type === "status" && b.time) || "" }));
