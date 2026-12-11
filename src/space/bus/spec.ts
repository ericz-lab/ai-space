import { parseActionSpec } from "../shortcuts/spec.ts";
import { assertEventName, parseTriggers } from "../scheduler/events.ts";
import { parseDuration } from "../scheduler/schedule.ts";
import type { EventTrigger } from "../scheduler/types.ts";
import { SPACE_APP } from "../space-app.ts";
import { CAPTURE_KINDS, type Capability, type CaptureKind, type CaptureSpec, DEFAULT_CALL_TIMEOUT_MS, type EventConsumption, type EventPublication, type EventsSpec, HTTP_METHODS, type HttpMethod, MAX_CALL_TIMEOUT_MS } from "./types.ts";

/**
 * The `events:` and `provides:` sections of space.yaml.
 *
 * ```yaml
 * events:
 *   publishes:
 *     - name: digest.added                       # bare string, or with description / example
 *       description: A video got its transcript and digest.
 *       example: { id: abc, channel: Weekly }
 *   consumes:
 *     - event: video-digest/digest.added         # one of task / http / neither (stream)
 *       filter: { channel: Weekly }
 *       task: import-weekly                      # → a trigger on that task (debounce and maxWait allowed)
 *     - { event: feed/item.added, http: { method: POST, path: /api/ingest } }
 *     - { event: feed/* }                        # read from GET /api/events/stream
 * provides:
 *   research:
 *     description: Research a symbol and return a verdict.
 *     http: { method: POST, path: /api/research }
 *     timeout: 2m
 *     callers: [portfolio]                       # default: every app on this space
 *     action: { ... }                            # optional: offered in the command box (shortcuts/spec.ts)
 *     capture: { kinds: [image, text], title, i18n? }  # optional: a place a client keeps a screenshot or a spoken note (docs/events.md#capture)
 * ```
 *
 * Parsing is strict, like the rest of the manifest: an unknown key or a bad value rejects the app.
 */

const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;
// A caller is an app on this space, `<hub>/<app>` for a call a hub forwards (docs/events.md#across-machines-peers),
// or `consumer:<name>` for an external consumer (docs/events.md#external-consumers).
const CALLER_RE = /^(?:consumer:[a-z0-9][a-z0-9._-]*|(?:[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)$/i;
const CONSUME_KEYS = ["event", "filter", "debounce", "maxWait", "task", "http"];

export const EMPTY_EVENTS_SPEC: EventsSpec = { publishes: [], consumes: [] };

export function parseEventsSpec(raw: unknown, ctx = "events"): EventsSpec {
  if (raw === undefined || raw === null) return EMPTY_EVENTS_SPEC;
  if (!isRecord(raw)) throw new Error(`${ctx} must be a mapping with publishes / consumes`);
  for (const key of Object.keys(raw)) if (key !== "publishes" && key !== "consumes") throw new Error(`${ctx} has unknown key "${key}"`);
  const publishes = parsePublishes(raw.publishes, `${ctx}.publishes`);
  const consumes = parseConsumes(raw.consumes, `${ctx}.consumes`);
  return { publishes, consumes };
}

function parsePublishes(raw: unknown, ctx: string): EventPublication[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${ctx} must be a list`);
  const seen = new Set<string>();
  return raw.map((item, i) => {
    const where = `${ctx}[${i}]`;
    const p = typeof item === "string" ? { name: item } : item;
    if (!isRecord(p)) throw new Error(`${where} must be an event name or a mapping with name / description / example`);
    for (const key of Object.keys(p)) if (!["name", "description", "example"].includes(key)) throw new Error(`${where} has unknown key "${key}"`);
    const name = typeof p.name === "string" ? p.name.trim() : "";
    if (!name) throw new Error(`${where}: name is required`);
    assertEventName(name);
    if (seen.has(name)) throw new Error(`${ctx}: "${name}" is declared twice`);
    seen.add(name);
    const description = optionalString(p.description, `${where}.description`);
    if (p.example !== undefined && !isRecord(p.example)) throw new Error(`${where}.example must be a mapping (the event's data)`);
    return { name, ...(description !== undefined ? { description } : {}), ...(p.example ? { example: p.example } : {}) };
  });
}

function parseConsumes(raw: unknown, ctx: string): EventConsumption[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${ctx} must be a list`);
  return raw.map((item, i) => {
    const where = `${ctx}[${i}]`;
    const c = typeof item === "string" ? { event: item } : item;
    if (!isRecord(c)) throw new Error(`${where} must be an event name or a mapping with event / filter / task / http`);
    for (const key of Object.keys(c)) if (!CONSUME_KEYS.includes(key)) throw new Error(`${where} has unknown key "${key}"`);
    // The event / filter / debounce / maxWait part is exactly a trigger.
    const [trigger] = parseTriggers(
      { event: c.event, ...(c.filter !== undefined ? { filter: c.filter } : {}), ...(c.debounce !== undefined ? { debounce: c.debounce } : {}), ...(c.maxWait !== undefined ? { maxWait: c.maxWait } : {}) },
      where,
    );
    if (!trigger) throw new Error(`${where}: event is required`);
    const base = { event: trigger.event, ...(trigger.filter ? { filter: trigger.filter } : {}) };
    const forms = ["task", "http"].filter((k) => c[k] !== undefined);
    if (forms.length > 1) throw new Error(`${where}: declare task or http, not both`);
    if (c.task !== undefined) {
      if (typeof c.task !== "string" || !NAME_RE.test(c.task.trim())) throw new Error(`${where}: task must be the name of one of the app's tasks`);
      return { ...base, kind: "task", task: c.task.trim(), ...(trigger.debounceMs !== undefined ? { debounceMs: trigger.debounceMs } : {}), ...(trigger.maxWaitMs !== undefined ? { maxWaitMs: trigger.maxWaitMs } : {}) };
    }
    if (trigger.debounceMs !== undefined || trigger.maxWaitMs !== undefined) throw new Error(`${where}: debounce and maxWait apply to task subscriptions only; http and stream deliver every event`);
    if (c.http !== undefined) {
      const { method, path } = parseHttp(c.http, `${where}.http`);
      // A delivery always carries the event as its body, which a GET cannot.
      if (method === "GET") throw new Error(`${where}.http: an event is delivered with a body; use POST, PUT, PATCH or DELETE`);
      return { ...base, kind: "http", method, path };
    }
    return { ...base, kind: "stream" };
  });
}

/** Task subscriptions as triggers on the named task, so the scheduler needs no new concept. */
export function triggersFromConsumes(spec: EventsSpec, taskNames: string[], ctx = "events.consumes"): Map<string, EventTrigger[]> {
  const out = new Map<string, EventTrigger[]>();
  for (const c of spec.consumes) {
    if (c.kind !== "task") continue;
    if (!taskNames.includes(c.task)) throw new Error(`${ctx}: task "${c.task}" is not declared under tasks`);
    const list = out.get(c.task) ?? [];
    list.push({ event: c.event, ...(c.filter ? { filter: c.filter } : {}), ...(c.debounceMs !== undefined ? { debounceMs: c.debounceMs } : {}), ...(c.maxWaitMs !== undefined ? { maxWaitMs: c.maxWaitMs } : {}) });
    out.set(c.task, list);
  }
  return out;
}

export function parseProvidesSpec(raw: unknown, ctx = "provides"): Capability[] {
  if (raw === undefined || raw === null) return [];
  if (!isRecord(raw)) throw new Error(`${ctx} must map capability names to mappings`);
  return Object.entries(raw).map(([name, item]) => {
    const where = `${ctx}.${name}`;
    if (!NAME_RE.test(name)) throw new Error(`${ctx}: "${name}" is not a capability name (letters, digits, dots, dashes, underscores)`);
    if (!isRecord(item)) throw new Error(`${where} must be a mapping with http / description / timeout / callers / action / capture`);
    for (const key of Object.keys(item)) if (!["description", "http", "timeout", "callers", "action", "capture"].includes(key)) throw new Error(`${where} has unknown key "${key}"`);
    if (item.http === undefined) throw new Error(`${where}: http is required`);
    const { method, path } = parseHttp(item.http, `${where}.http`);
    const description = optionalString(item.description, `${where}.description`);
    const timeoutMs = item.timeout === undefined ? DEFAULT_CALL_TIMEOUT_MS : parseDuration(item.timeout as string | number);
    if (timeoutMs < 1_000 || timeoutMs > MAX_CALL_TIMEOUT_MS) throw new Error(`${where}: timeout must be between 1s and 15m`);
    let callers: string[] | undefined;
    if (item.callers !== undefined) {
      if (!Array.isArray(item.callers) || !item.callers.length || !item.callers.every((x) => typeof x === "string" && CALLER_RE.test(x))) throw new Error(`${where}: callers must be a non-empty list of callers (<app>, <hub>/<app> or consumer:<name>)`);
      callers = [...new Set(item.callers as string[])];
    }
    // A user-facing action (docs/shortcuts.md#app-actions); the operator runs it, so `callers` must let `space` in.
    const action = item.action === undefined ? undefined : parseActionSpec(item.action, `${where}.action`);
    if (action && callers && !callers.includes(SPACE_APP)) throw new Error(`${where}: an action is called as space; add space to callers`);
    // A place a client's capture can be kept (docs/events.md#capture); called as space too.
    const capture = item.capture === undefined ? undefined : parseCaptureSpec(item.capture, `${where}.capture`);
    if (capture && callers && !callers.includes(SPACE_APP)) throw new Error(`${where}: a capture target is called as space; add space to callers`);
    if (capture && method !== "POST") throw new Error(`${where}: a capture target takes a POST`);
    return { name, ...(description !== undefined ? { description } : {}), method, path, timeoutMs, ...(callers ? { callers } : {}), ...(action ? { action } : {}), ...(capture ? { capture } : {}) };
  });
}

function parseHttp(raw: unknown, ctx: string): { method: HttpMethod; path: string } {
  if (!isRecord(raw)) throw new Error(`${ctx} must be a mapping with path (and method)`);
  for (const key of Object.keys(raw)) if (key !== "method" && key !== "path") throw new Error(`${ctx} has unknown key "${key}"`);
  const method = String(raw.method ?? "POST").toUpperCase();
  if (!(HTTP_METHODS as readonly string[]).includes(method)) throw new Error(`${ctx}: unsupported method ${method}`);
  if (typeof raw.path !== "string" || !raw.path.startsWith("/")) throw new Error(`${ctx}: path must start with / (on the app's own service)`);
  return { method: method as HttpMethod, path: raw.path };
}

function optionalString(v: unknown, what: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !v.trim()) throw new Error(`${what} must be a non-empty string`);
  return v.trim();
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `capture: { kinds: [image | text, …], title, i18n?: { zh: { title } } }` on a capability. */
export function parseCaptureSpec(raw: unknown, ctx: string): CaptureSpec {
  if (!isRecord(raw)) throw new Error(`${ctx} must be a mapping with kinds / title / i18n`);
  for (const key of Object.keys(raw)) if (!["kinds", "title", "i18n"].includes(key)) throw new Error(`${ctx} has unknown key "${key}"`);
  if (!Array.isArray(raw.kinds) || !raw.kinds.length || !raw.kinds.every((k) => (CAPTURE_KINDS as readonly unknown[]).includes(k))) throw new Error(`${ctx}.kinds must list ${CAPTURE_KINDS.join(", ")}`);
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) throw new Error(`${ctx}.title is required`);
  let i18n: Record<string, { title: string }> | undefined;
  if (raw.i18n !== undefined) {
    if (!isRecord(raw.i18n)) throw new Error(`${ctx}.i18n must map languages to { title }`);
    i18n = {};
    for (const [lang, v] of Object.entries(raw.i18n)) {
      if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang) || !isRecord(v) || typeof v.title !== "string" || !v.title.trim() || Object.keys(v).some((k) => k !== "title")) throw new Error(`${ctx}.i18n.${lang} must be { title }`);
      i18n[lang] = { title: v.title.trim() };
    }
  }
  return { kinds: [...new Set(raw.kinds as CaptureKind[])], title, ...(i18n ? { i18n } : {}) };
}
