import { randomBytes } from "node:crypto";
import { isFields } from "../decode.ts";
import { assertEventName, matches, MAX_EVENT_DATA_BYTES } from "../scheduler/events.ts";
import { effectiveEnabled, effectiveTarget, type EventInput, type SpaceEvent, type Task } from "../scheduler/types.ts";
import { newSecret, type Signed, verify } from "./signature.ts";
import { type HookRow, type HookStore } from "./store.ts";
import { HOOK_FORMS, type HookDelivery, type HookForm, type HookOutcome, type HookTask, type HookView } from "./types.ts";

/**
 * Webhooks (docs/hooks.md): a hook turns a signed request into one event, and nothing else. What its tasks may do is
 * theirs: nothing here reads a permission, a model or a target from a body.
 */

/** Accepted requests a minute, per hook. */
export const RATE = 60;
/** How far a request's own time may be from this machine's. */
export const TOLERANCE_MS = 5 * 60_000;
export const MAX_HOOKS = 100;
/** Badly signed requests written to a hook's history a minute: whoever has the address could otherwise fill the disk. */
const NOTED_BAD = 30;
const MINUTE = 60_000;
/** ai-space's own events (docs/events.md#events-of-ai-space-itself). */
const OWN_APP = "space";

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export class HookError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type HookInput = { name: string; event: string; form: HookForm };

/** `{ name, event?, form? }`; the event is `hooks/<name>` when none is given. */
export function parseHookInput(raw: unknown): HookInput {
  if (!isFields(raw)) throw new HookError(400, "body must be a JSON object with name / event / form");
  for (const k of Object.keys(raw)) if (!["name", "event", "form"].includes(k)) throw new HookError(400, `unknown key "${k}"`);
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!NAME_RE.test(name)) throw new HookError(400, "name must be 1-63 lowercase letters, digits, dots, dashes or underscores");
  const form = HOOK_FORMS.find((f) => f === (raw.form ?? "standard"));
  if (!form) throw new HookError(400, `form must be ${HOOK_FORMS.join(" or ")}`);
  const event = raw.event === undefined || raw.event === "" ? `hooks/${name}` : typeof raw.event === "string" ? raw.event.trim() : "";
  const [app, one, more] = event.split("/");
  try {
    if (!app || !one || more !== undefined) throw new Error("no app or no name");
    assertEventName(app);
    assertEventName(one);
  } catch {
    throw new HookError(400, "event must be <app>/<event>: letters, digits, dots, dashes and underscores");
  }
  if (app.toLowerCase() === OWN_APP) throw new HookError(400, "space/* events are ai-space's own");
  return { name, event, form };
}

/** What a sender is answered. */
export type Received = { status: number; body: Record<string, unknown>; retryAfter?: number };

export type HooksOptions = {
  store: HookStore;
  publish: (input: EventInput) => { event: SpaceEvent; matched: Task[] };
  tasks: () => Task[];
  now?: () => number;
};

/** The one answer to an unknown address, a wrong secret and no signature. */
const NOT_ACCEPTED: Received = { status: 401, body: { ok: false, error: "not accepted" } };
const refused = (status: number, error: string, more: Partial<Received> = {}): Received => ({ status, body: { ok: false, error }, ...more });

export class HooksService {
  private readonly now: () => number;
  /** Per hook, the times of the last minute's accepted requests. */
  private readonly taken = new Map<string, number[]>();
  private readonly bad = new Map<string, { since: number; n: number }>();
  /** What an unknown address is checked against, so that it costs what a known one does. */
  private readonly nobody: HookRow = { id: "", name: "", event: "", form: "standard", secret: newSecret("standard"), createdAt: 0, rotatedAt: null };

  constructor(private readonly o: HooksOptions) {
    this.now = o.now ?? Date.now;
  }

  list(): HookView[] {
    const tasks = this.o.tasks();
    return this.o.store.list().map((h) => this.view(h, tasks));
  }

  get(name: string): HookView {
    return this.view(this.need(name), this.o.tasks());
  }

  /** The answer carries the secret, which no other call does. */
  create(input: HookInput): { hook: HookView; secret: string } {
    if (this.o.store.byName(input.name)) throw new HookError(409, `hook ${input.name} exists (rotate its secret, or remove it first)`);
    if (this.o.store.list().length >= MAX_HOOKS) throw new HookError(409, `at most ${MAX_HOOKS} hooks`);
    const secret = newSecret(input.form);
    this.o.store.add({ id: randomBytes(24).toString("base64url"), ...input, secret, createdAt: this.now(), rotatedAt: null });
    return { hook: this.get(input.name), secret };
  }

  rotate(name: string): { hook: HookView; secret: string } {
    const h = this.need(name), secret = newSecret(h.form);
    this.o.store.rotate(h.id, secret, this.now());
    return { hook: this.get(name), secret };
  }

  remove(name: string): void {
    const h = this.need(name);
    this.o.store.remove(h.id);
    this.taken.delete(h.id);
    this.bad.delete(h.id);
  }

  deliveries(name: string, limit = 50): HookDelivery[] {
    return this.o.store.deliveries(this.need(name).id, Math.max(1, Math.min(limit, 400))).map((d) => ({
      id: d.id, at: new Date(d.at).toISOString(), outcome: d.outcome, bytes: d.bytes,
      ...(d.delivery ? { delivery: d.delivery } : {}), ...(d.event !== null ? { event: d.event } : {}), ...(d.tasks !== null ? { tasks: d.tasks } : {}),
    }));
  }

  /** A request that was cut off for its size, before anything of it was looked at. */
  tooLarge(id: string, bytes: number): Received {
    const h = this.o.store.byId(id);
    if (h) this.noteBad(h, "size", bytes);
    return refused(413, `at most ${MAX_EVENT_DATA_BYTES} bytes`);
  }

  /**
   * One request, in the order docs/hooks.md#signed-requests gives. Nothing waits in here, so two copies of a delivery
   * that arrive together are still told apart.
   */
  receive(id: string, headers: Headers, raw: Uint8Array): Received {
    if (raw.byteLength > MAX_EVENT_DATA_BYTES) return this.tooLarge(id, raw.byteLength);
    const found = this.o.store.byId(id);
    const h = found ?? this.nobody;
    const signed = verify(h.form, h.secret, headers, raw);
    if (!found) return NOT_ACCEPTED;
    if (!signed) {
      this.noteBad(h, "signature", raw.byteLength);
      return NOT_ACCEPTED;
    }
    const now = this.now();
    const note = (outcome: HookOutcome, more: { event?: number; tasks?: number } = {}) =>
      this.o.store.record(h.id, { at: now, outcome, delivery: signed.delivery ?? null, bytes: raw.byteLength, event: more.event ?? null, tasks: more.tasks ?? null });
    if (signed.at !== undefined && Math.abs(now - signed.at) > TOLERANCE_MS) {
      note("time");
      return refused(400, "webhook-timestamp is more than 5 minutes off");
    }
    if (this.o.store.seen(h.id, signed.keys)) {
      note("repeated");
      return { status: 200, body: { ok: true, repeated: true } };
    }
    const recent = (this.taken.get(h.id) ?? []).filter((t) => t > now - MINUTE);
    if (recent.length >= RATE) {
      note("rate");
      const retryAfter = Math.max(1, Math.ceil((recent[0]! + MINUTE - now) / 1000));
      return refused(429, `at most ${RATE} a minute`, { retryAfter });
    }
    const data = eventData(h.form, headers, raw);
    if (typeof data === "string") {
      note("body");
      return refused(400, data);
    }
    const [app, name] = h.event.split("/") as [string, string];
    const { event, matched } = this.o.publish({ app, name, data, at: now, hook: h.name });
    // After the event is stored: a crash in between starts it twice, where the other order would lose it.
    this.took(h, signed, now, recent);
    note("accepted", { event: event.id, tasks: matched.length });
    return { status: 202, body: { ok: true } };
  }

  private took(h: HookRow, signed: Signed, now: number, recent: number[]): void {
    this.o.store.take(h.id, signed.keys, now);
    this.taken.set(h.id, [...recent, now]);
  }

  private noteBad(h: HookRow, outcome: HookOutcome, bytes: number): void {
    const now = this.now();
    const b = this.bad.get(h.id);
    const run = b && now - b.since < MINUTE ? b : { since: now, n: 0 };
    this.bad.set(h.id, run);
    if (run.n++ < NOTED_BAD) this.o.store.record(h.id, { at: now, outcome, delivery: null, bytes, event: null, tasks: null });
  }

  private need(name: string): HookRow {
    const h = this.o.store.byName(name);
    if (!h) throw new HookError(404, `unknown hook: ${name}`);
    return h;
  }

  private view(h: HookRow, tasks: Task[]): HookView {
    const last = this.o.store.deliveries(h.id, 1)[0];
    return {
      name: h.name, path: `/hooks/${h.id}`, event: h.event, form: h.form, createdAt: new Date(h.createdAt).toISOString(),
      ...(h.rotatedAt ? { rotatedAt: new Date(h.rotatedAt).toISOString() } : {}),
      ...(last ? { last: { at: new Date(last.at).toISOString(), outcome: last.outcome } } : {}),
      tasks: tasks.flatMap((t) => hookTask(t, h.event)),
    };
  }
}

/** The task as a hook's page shows it, when a trigger of its names the event (its filter aside). */
function hookTask(t: Task, name: string): HookTask[] {
  const probe: SpaceEvent = { id: 0, name, app: name.split("/")[0]!, data: {}, at: 0 };
  const hits = (t.triggers ?? []).filter((x) => matches({ event: x.event }, probe));
  if (!hits.length || t.orphaned) return [];
  const target = effectiveTarget(t);
  const acts = target.kind === "agent" && (target.permissionMode === "acceptEdits" || target.permissionMode === "bypassPermissions" || Boolean(target.tools?.length));
  return [{ id: t.id, app: t.app, name: t.name, enabled: effectiveEnabled(t), filtered: hits.every((x) => x.filter !== undefined), acts }];
}

/** The body as an event's data, or what is wrong with it. */
function eventData(form: HookForm, headers: Headers, raw: Uint8Array): Record<string, unknown> | string {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return "the body must be JSON";
  }
  if (!isFields(body)) return "the body must be a JSON object";
  const event = form === "github" ? headers.get("x-github-event") : null;
  // Built anew, so a body's own field of that name cannot pose as GitHub's.
  const { "x-github-event": _, ...rest } = body;
  const data = form === "github" ? { ...rest, ...(event ? { "x-github-event": event.slice(0, 100) } : {}) } : body;
  return Buffer.byteLength(JSON.stringify(data)) > MAX_EVENT_DATA_BYTES ? `at most ${MAX_EVENT_DATA_BYTES} bytes as an event` : data;
}
