import type { DelegationView } from "../agents/delegation-view.ts";
import type { ChatFeatures } from "../runtimes/types.ts";
import type { TeamStore } from "../team/store.ts";
import type { GoalView } from "./goals.ts";
import { ImportError, importOrders } from "./import.ts";
import { scheduleView } from "./schedules.ts";
import { type GroupService, groupMessageView } from "./groups.ts";
import type { LeadView, OrdersService } from "./service.ts";
import type { OrdersStore } from "./store.ts";
import { MAX_IMAGE_BYTES, type Order, OrdersError, type Topic, orderLabel, orderUrl } from "./types.ts";
import { bodyFields, type Fields, fieldsOrNull } from "../decode.ts";
import { error, json, type Handler } from "../http.ts";

/**
 * HTTP surface of the orders (docs/orders.md), the owner's only: an app's token or any other
 * credential is refused (403), and so is a write from another site's page (`guardBrowserWrites`).
 *
 *   GET    /api/orders?archived=1          { topics, sorting, settings, channels, full, director, capabilities }: topics most recently active first
 *   POST   /api/orders                     { text, id?, via?, topic?, model?, to?, mode?, effort?, when?, image?: { mediaType, data } } a typed order (the page)
 *   GET    /api/orders/settings            { topicDays, notify } and the notify channels
 *   PUT    /api/orders/settings            { topicDays?, notify? }
 *   GET    /api/orders/topics/:id          one topic with its orders (and an imported room's transcript)
 *   PATCH  /api/orders/topics/:id          { title?, archived?, model?, mode?, effort? } (null: back to the lead's setting)
 *   POST   /api/orders/topics/:id/done     the person closes a topic that waits for them or failed → { topic } (409 while something runs)
 *   POST   /api/orders/topics/:id/fork     a new topic whose first turn runs on a copy of this one's conversation → 201 { topic } (docs/sessions.md#forking-a-topic)
 *   PUT    /api/orders/topics/:id/goal     { text, doneWhen, maxRounds? } the topic's goal (goals.ts) → { topic }; DELETE clears it → { removed }
 *   GET    /api/orders/:id                 one order and its topic (a deep link's target)
 *   DELETE /api/orders/:id                 the order and its screenshot's file
 *   POST   /api/orders/:id/move            { topic } or { title } (a new topic); one that still waits starts there
 *   POST   /api/orders/:id/resend          hand the order to its topic's lead again
 *   POST   /api/orders/:id/now             a waiting (queued) order or one a turn ended without reading, into the running turn now, or a turn started; 409 for any other
 *   GET    /api/orders/:id/image           the screenshot, to the owner only, never cached
 *   POST   /api/orders/import              { kind: decree | hive, from?, images?, machine?, hiveMachine?, dryRun? } → { report } (import.ts)
 *   GET    /api/orders/schedules           { schedules } (schedules.ts)
 *   POST   /api/orders/schedules           { title, text, to?, model?, schedule, into?, enabled?, tellDone? } → { schedule }
 *   POST   /api/orders/schedules/propose   { text, timezone } → { proposal: { title, text, schedule, nextAt } }, 422 when no time was understood
 *   PATCH  /api/orders/schedules/:id       any of the fields above → { schedule }
 *   DELETE /api/orders/schedules/:id
 *   POST   /api/orders/schedules/:id/run   its order now, whatever its time → { order }
 *   GET    /api/orders/groups?archived=1   { groups } (groups.ts, docs/orders.md#groups); GET /api/orders carries them too
 *   POST   /api/orders/groups              { title, members: [role], lead? } → 201 { group }
 *   GET    /api/orders/groups/:id          { group, messages }
 *   PATCH  /api/orders/groups/:id          { title?, archived?, lead?, add?: [role], remove?: [role] } → { group }
 *   POST   /api/orders/groups/:id/messages { text, id? } → 201 { message, turns }: the members it addresses, in order
 *   POST   /api/orders/groups/:id/stop     the running turn stopped, the queued ones dropped → { stopped, cancelled }
 *
 * The capture target `space/order` is not a route here: it is the bus's built-in capability
 * (`captureHandler`), reached through `POST /api/capture/text|image?to=space/order` like any target.
 */

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Routes = Record<string, Partial<Record<Method, Handler>>>;

export type OrdersApiOptions = {
  service: OrdersService;
  store: OrdersStore;
  team: TeamStore;
  /** `null` for the owner; anything else is refused. Absent: everyone is the owner. */
  callerApp?: (req: Request) => Promise<string | null>;
  /** The notify channels, for the setting's choices. */
  channels?: () => string[];
  /** The delegations of a Director session (docs/orders.md#delegation), oldest first. */
  delegations?: (session: string) => DelegationView[];
  /** `POST /api/orders/import` (orders/import.ts): this Space's data directory and name; absent = 404. */
  imports?: { dataDir: string; spaceName: string; fetch?: typeof fetch };
  /** The runtime a new Director conversation starts on without a model, for the page's Default (docs/orders.md#the-model-of-a-topic). */
  directorRuntime?: () => string;
  /** What each runtime's chat does with plan mode, effort and an added message, by runtime name (`chatFeatures`). */
  capabilities?: () => Record<string, ChatFeatures>;
  /** Groups (docs/orders.md#groups); absent: the group routes answer 404 and the list carries none. */
  groups?: GroupService;
};

/**
 * `via` as a request says it. Not `schedule`: that is the ticker's word for an order the person wrote here, and lets
 * the topic's turns update a widget the order names (docs/dashboards.md#made-widgets).
 */
function saidVia(raw: string): string {
  if (raw === "schedule") throw new OrdersError(400, "via schedule is a scheduled order's own; make one with POST /api/orders/schedules");
  return raw;
}

/** The page's typed order: words, and a pasted picture as base64 (about 4/3 of the picture's cap). */
const MAX_TYPED_BODY = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 64 * 1024;

export function topicView(t: Topic, extra: { lead: LeadView; queued?: number; notRead?: number; orders?: number; asking?: string[]; delegations?: DelegationView[]; full?: boolean; runtime?: string; goal?: GoalView }) {
  return {
    id: t.id,
    title: t.title,
    sessionId: t.sessionId,
    runId: t.runId,
    state: t.state,
    summary: t.summary,
    createdAt: new Date(t.createdAt).toISOString(),
    lastActiveAt: new Date(t.lastActiveAt).toISOString(),
    archived: t.archived,
    model: t.model,
    // Who leads the topic (the Director, or the member it was given to), its mode and effort for the next turns.
    lead: extra.lead,
    mode: t.mode,
    effort: t.effort,
    // Waiting orders that were queued for the next turn.
    queued: extra.queued ?? 0,
    // Orders added to a turn that ended without reading them: the person sends them again, or not.
    ...(extra.notRead ? { notRead: extra.notRead } : {}),
    // The runtime its conversation runs on: a model for the topic must be one of this runtime's.
    ...(extra.runtime ? { runtime: extra.runtime } : {}),
    ...(extra.orders !== undefined ? { orders: extra.orders } : {}),
    ...(extra.asking?.length ? { asking: extra.asking } : {}),
    ...(extra.delegations?.length ? { delegations: extra.delegations } : {}),
    ...(extra.full ? { full: true } : {}),
    // The topic it was forked from, and whether its first turn still has to copy that conversation.
    ...(t.forkedFrom !== null ? { forkedFrom: t.forkedFrom, ...(t.sessionId ? {} : { forkPending: true }) } : {}),
    // The GitHub issue it was opened from (orders/issues.ts).
    ...(t.issue ? { issue: t.issue } : {}),
    // Its goal, its rounds and verdicts (docs/orders.md#goals).
    ...(extra.goal ? { goal: extra.goal } : {}),
  };
}

/** A group as the page lists it: its members with their status, what it waits on, its last words. */
export function groupView(t: Topic, groups: GroupService, store: OrdersStore) {
  const asking = groups.asking(t);
  return {
    id: t.id,
    kind: "group" as const,
    title: t.title,
    state: t.state,
    summary: t.summary,
    createdAt: new Date(t.createdAt).toISOString(),
    lastActiveAt: new Date(t.lastActiveAt).toISOString(),
    archived: t.archived,
    lead: t.groupLead ?? "",
    members: groups.memberViews(t),
    messages: store.groups.count(t.id),
    ...(asking.length ? { asking } : {}),
  };
}

export function orderView(o: Order) {
  return {
    id: o.id,
    label: orderLabel(o.id),
    topic: o.topicId,
    text: o.text,
    via: o.via,
    ...(o.imageMime ? { image: { mime: o.imageMime, bytes: o.imageBytes, url: `/api/orders/${o.id}/image` } } : {}),
    createdAt: new Date(o.createdAt).toISOString(),
    runId: o.runId,
    routedBy: o.routedBy,
    ...(o.model ? { model: o.model } : {}),
    url: orderUrl(o.id),
    /** Sorted, and no turn has taken it yet. */
    waiting: o.topicId !== null && o.runId === null,
    /** Waiting for the running turn's end rather than steered into it (`when: "queue"`). */
    queued: o.queued && o.runId === null,
    /** Added to a turn (`runId`) that ended without reading it: `POST /api/orders/:id/now` gives it again. */
    ...(o.given === "unread" ? { notRead: true } : {}),
  };
}

export function createOrdersRoutes(opts: OrdersApiOptions): Routes {
  const { service, store } = opts;
  const owner =
    (h: Handler): Handler =>
    async (req) => {
      if (opts.callerApp && (await opts.callerApp(req)) !== null) return error(403, "orders are the owner's");
      try {
        return await h(req);
      } catch (e) {
        if (e instanceof OrdersError) return error(e.status, e.message);
        return error(400, (e as Error).message ?? String(e));
      }
    };
  const idOf = (req: { params: Record<string, string> }) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new OrdersError(400, "the id must be a positive whole number");
    return id;
  };
  const settingsView = () => ({ ok: true, settings: service.settings(), channels: opts.channels?.() ?? [] });
  /** A topic as the page lists it: its orders' count, what it waits on, its delegations, whether full permission is in force. */
  const listed = (t: Topic, count: { orders: number; queued: number; notRead: number }) => {
    const activity = service.delegationActivity(t);
    return topicView(t, { lead: service.leadView(t), ...count, asking: service.asking(t, activity), full: service.full(t, activity), runtime: service.sessionRuntime(t), goal: service.goals.view(t.id), ...(t.sessionId && opts.delegations ? { delegations: opts.delegations(t.sessionId) } : {}) });
  };
  /** A topic named beside something else (an order, a patch): its lead and what it is, without its activity. */
  const plain = (t: Topic) => topicView(t, { lead: service.leadView(t), queued: store.queuedCount(t.id), notRead: store.unreadCount(t.id), runtime: service.sessionRuntime(t), goal: service.goals.view(t.id) });
  const body = async (req: Request) => {
    const b = (await req.json().catch(() => null)) as unknown;
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new OrdersError(400, "the body must be a JSON object");
    return b as Record<string, unknown>;
  };
  const needGroups = () => {
    if (!opts.groups) throw new OrdersError(404, "groups are not available here");
    return opts.groups;
  };
  /** The Director's setting, which a topic without a model of its own follows: its team model, or the runtime it starts on. */
  const director = () => {
    const model = opts.team.director().model;
    return { model, runtime: model ? model.slice(0, model.indexOf("/")) : (opts.directorRuntime?.() ?? null) };
  };

  return {
    "/api/orders": {
      GET: owner((req) => {
        const archived = new URL(req.url).searchParams.get("archived") === "1";
        const counts = store.counts();
        const topics = store.topics({ archived }).map((t) => listed(t, counts.get(t.id) ?? { orders: 0, queued: 0, notRead: 0 }));
        const groups = opts.groups ? store.groupTopics({ archived }).map((t) => groupView(t, opts.groups!, store)) : [];
        return json({ ...settingsView(), topics, groups, sorting: service.sortingCount(), full: opts.team.director().permission === "full", director: director(), capabilities: opts.capabilities?.() ?? {} });
      }),
      POST: owner(async (req) => {
        if (Number(req.headers.get("content-length") ?? 0) > MAX_TYPED_BODY) return error(413, "the order is too large");
        const raw = await req.arrayBuffer();
        if (raw.byteLength > MAX_TYPED_BODY) return error(413, "the order is too large");
        let body: Fields | null;
        try {
          body = fieldsOrNull(JSON.parse(new TextDecoder().decode(raw)));
        } catch {
          body = null;
        }
        if (!body) return error(400, "the body must be JSON { text, id?, via?, topic?, image? }");
        let image: { bytes: Uint8Array } | undefined;
        if (body.image !== undefined) {
          const img = body.image as { data?: unknown } | null;
          if (!img || typeof img.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(img.data)) return error(400, "image must be { mediaType, data } with base64 data");
          image = { bytes: new Uint8Array(Buffer.from(img.data, "base64")) };
        }
        const topic = body.topic === undefined || body.topic === null ? undefined : Number(body.topic);
        if (topic !== undefined && !Number.isInteger(topic)) return error(400, "topic must be a topic id");
        if (body.model !== undefined && body.model !== null && typeof body.model !== "string") return error(400, "model must be one of this Space's chat models");
        if (body.to !== undefined && body.to !== null && typeof body.to !== "string") return error(400, "to must be the role of a team member");
        const { order, created } = await service.submit({
          ...(typeof body.to === "string" ? { to: body.to } : {}),
          ...(body.mode !== undefined ? { mode: body.mode as "plan" | null } : {}),
          ...(body.effort !== undefined ? { effort: body.effort as string | null } : {}),
          ...(body.when !== undefined ? { when: body.when as "now" } : {}),
          text: typeof body.text === "string" ? body.text : "",
          ...(typeof body.id === "string" ? { clientId: body.id } : {}),
          via: typeof body.via === "string" ? saidVia(body.via) : "type",
          ...(image ? { image } : {}),
          ...(topic !== undefined ? { topicId: topic } : {}),
          ...(typeof body.model === "string" ? { model: body.model } : {}),
          ...(body.goal !== undefined ? { goal: body.goal } : {}),
        });
        return json({ ok: true, order: orderView(order), created, url: orderUrl(order.id), label: orderLabel(order.id) }, created ? 201 : 200);
      }),
    },

    // The old path's history (docs/orders.md#importing-the-old-path): reads the app's data, adds what is not here.
    "/api/orders/import": {
      POST: owner(async (req) => {
        if (!opts.imports) return error(404, "imports are not available here");
        const body = await bodyFields(req);
        if (!body || typeof body !== "object") return error(400, "the body must be JSON { kind: decree | hive, from?, images?, machine?, hiveMachine?, dryRun? }");
        const str = (k: string) => (typeof body[k] === "string" && (body[k] as string).trim() ? (body[k] as string).trim() : undefined);
        if (body.kind !== "decree" && body.kind !== "hive") return error(400, "kind must be decree or hive");
        try {
          const report = await importOrders(store, {
            kind: body.kind,
            ...(str("from") ? { from: str("from") } : {}),
            ...(str("images") ? { images: str("images") } : {}),
            ...(str("machine") ? { machine: str("machine") } : {}),
            ...(str("hiveMachine") ? { hiveMachine: str("hiveMachine") } : {}),
            dryRun: body.dryRun === true,
            dataDir: opts.imports.dataDir,
            spaceName: opts.imports.spaceName,
            ...(opts.imports.fetch ? { fetch: opts.imports.fetch } : {}),
          });
          return json({ ok: true, report });
        } catch (e) {
          if (e instanceof ImportError) return error(400, e.message);
          throw e;
        }
      }),
    },

    "/api/orders/settings": {
      GET: owner(() => json(settingsView())),
      PUT: owner(async (req) => {
        service.setSettings(await req.json().catch(() => null));
        return json(settingsView());
      }),
    },

    "/api/orders/topics/:id": {
      GET: owner((req) => {
        const t = store.topic(idOf(req));
        if (!t || t.kind === "group") return error(404, `unknown topic ${req.params.id}`);
        const orders = store.ofTopic(t.id);
        const transcript = store.transcript(t.id);
        return json({ ok: true, topic: listed(t, { orders: orders.length, queued: store.queuedCount(t.id), notRead: store.unreadCount(t.id) }), orders: orders.map(orderView), delegations: t.sessionId && opts.delegations ? opts.delegations(t.sessionId) : [], full: service.full(t), ...(transcript ? { transcript: { source: transcript.source, given: transcript.givenAt !== null, lines: transcript.lines.map((l) => ({ at: new Date(l.at).toISOString(), who: l.who, text: l.text })) } } : {}) });
      }),
      PATCH: owner(async (req) => {
        const body = await bodyFields(req);
        if (!body || typeof body !== "object") return error(400, "the body must be JSON { title?, archived?, model? }");
        const t = service.renameTopic(idOf(req), body);
        return json({ ok: true, topic: plain(t) });
      }),
    },

    "/api/orders/topics/:id/done": {
      POST: owner((req) => json({ ok: true, topic: plain(service.finishTopic(idOf(req))) })),
    },

    "/api/orders/topics/:id/fork": {
      POST: owner((req) => json({ ok: true, topic: plain(service.forkTopic(idOf(req))) }, 201)),
    },

    // A topic's goal (docs/orders.md#goals): set or replace it, clear it.
    "/api/orders/topics/:id/goal": {
      PUT: owner(async (req) => json({ ok: true, topic: plain(service.setGoal(idOf(req), await bodyFields(req))) })),
      DELETE: owner((req) => json({ ok: true, removed: service.clearGoal(idOf(req)) })),
    },

    "/api/orders/:id": {
      GET: owner((req) => {
        const o = store.get(idOf(req));
        if (!o) return error(404, `unknown order ${req.params.id}`);
        const t = o.topicId === null ? undefined : store.topic(o.topicId);
        return json({ ok: true, order: orderView(o), topic: t ? plain(t) : null });
      }),
      DELETE: owner(async (req) => {
        if (!(await store.remove(idOf(req)))) return error(404, `unknown order ${req.params.id}`);
        return json({ ok: true });
      }),
    },

    "/api/orders/:id/move": {
      POST: owner(async (req) => {
        const body = await bodyFields(req);
        const topic = body?.topic === undefined || body.topic === null ? undefined : Number(body.topic);
        if (topic !== undefined && !Number.isInteger(topic)) return error(400, "topic must be a topic id");
        const order = service.move(idOf(req), { ...(topic !== undefined ? { topicId: topic } : {}), ...(typeof body?.title === "string" ? { title: body.title } : {}) });
        return json({ ok: true, order: orderView(order) });
      }),
    },

    "/api/orders/:id/resend": {
      POST: owner((req) => {
        service.resend(idOf(req));
        return json({ ok: true });
      }),
    },

    "/api/orders/:id/now": {
      POST: owner((req) => {
        service.releaseNow(idOf(req));
        return json({ ok: true });
      }),
    },

    // Scheduled orders (docs/orders.md#scheduled-orders). Literal paths, so they never read as an order's id.
    "/api/orders/schedules": {
      GET: owner(() => json({ ok: true, schedules: service.scheduled.schedules().map(scheduleView) })),
      POST: owner(async (req) => json({ ok: true, schedule: scheduleView(await service.scheduled.createSchedule(await body(req))) }, 201)),
    },
    "/api/orders/schedules/propose": {
      POST: owner(async (req) => {
        const b = await body(req);
        const p = await service.scheduled.propose(b.text, b.timezone);
        return json({ ok: true, proposal: { title: p.title, text: p.text, schedule: p.schedule, nextAt: new Date(p.nextAt).toISOString() } });
      }),
    },
    "/api/orders/schedules/:id": {
      PATCH: owner(async (req) => json({ ok: true, schedule: scheduleView(await service.scheduled.patchSchedule(idOf(req), await body(req))) })),
      DELETE: owner((req) => {
        service.scheduled.removeSchedule(idOf(req));
        return json({ ok: true });
      }),
    },
    "/api/orders/schedules/:id/run": {
      POST: owner(async (req) => json({ ok: true, order: orderView(await service.scheduled.runSchedule(idOf(req))) })),
    },

    // Groups (docs/orders.md#groups). Literal `groups`, so it never reads as an order's id.
    "/api/orders/groups": {
      GET: owner((req) => {
        const g = needGroups();
        const archived = new URL(req.url).searchParams.get("archived") === "1";
        return json({ ok: true, groups: store.groupTopics({ archived }).map((t) => groupView(t, g, store)) });
      }),
      POST: owner(async (req) => {
        const g = needGroups();
        const t = await g.create(await body(req));
        return json({ ok: true, group: groupView(t, g, store) }, 201);
      }),
    },
    "/api/orders/groups/:id": {
      GET: owner((req) => {
        const g = needGroups();
        const t = g.group(idOf(req));
        return json({ ok: true, group: groupView(t, g, store), messages: store.groups.messages(t.id).filter((m) => m.status !== "cancelled").map(groupMessageView) });
      }),
      PATCH: owner(async (req) => {
        const g = needGroups();
        const t = await g.patch(idOf(req), await body(req));
        return json({ ok: true, group: groupView(t, g, store) });
      }),
    },
    "/api/orders/groups/:id/messages": {
      POST: owner(async (req) => {
        const g = needGroups();
        const b = await body(req);
        const extra = Object.keys(b).filter((k) => k !== "text" && k !== "id");
        if (extra.length) return error(400, `unknown field ${extra.join(", ")}`);
        const r = g.post(idOf(req), { text: b.text, ...(b.id !== undefined ? { clientId: b.id } : {}) });
        return json({ ok: true, message: groupMessageView(r.message), turns: r.turns, created: r.created }, r.created ? 201 : 200);
      }),
    },
    "/api/orders/groups/:id/stop": {
      POST: owner((req) => json({ ok: true, ...needGroups().stop(idOf(req)) })),
    },

    "/api/orders/:id/image": {
      GET: owner(async (req) => {
        const o = store.get(idOf(req));
        if (!o?.imagePath || !o.imageMime) return error(404, "no screenshot");
        const file = Bun.file(o.imagePath);
        if (!(await file.exists())) return error(404, "no screenshot");
        return new Response(file, { headers: { "content-type": o.imageMime, "cache-control": "private, no-store", "x-content-type-options": "nosniff", "content-disposition": "inline" } });
      }),
    },
  };
}

/** The callers the built-in capture target accepts: the operator here, or a hub's operator forwarding. */
export const acceptsCaptureCaller = (caller: string) => caller === "space" || /^[a-z0-9][a-z0-9._-]*\/space$/i.test(caller);

/**
 * The built-in capture target `space/order` (docs/orders.md#the-capture-target), as the bus calls
 * it in process: JSON `{ text, via?, id }` from the text route, or multipart `file`, `text`, `via`,
 * `id` from the image route (a picture without words is refused). Answers `{ ok, url, label }`;
 * a repeated `id` answers the first order.
 */
export function captureHandler(service: OrdersService): (req: Request) => Promise<Response> {
  return async (req) => {
    const caller = req.headers.get("x-space-caller") ?? "";
    if (!acceptsCaptureCaller(caller)) return error(403, "space/order takes orders from the panel's clients only");
    const type = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    try {
      let input: Parameters<OrdersService["submit"]>[0];
      if (type === "multipart/form-data") {
        const form = await req.formData().catch(() => null);
        if (!form) return error(400, "the body must be multipart form data");
        const file = form.get("file");
        const text = form.get("text");
        const via = form.get("via");
        const id = form.get("id");
        if (!(file instanceof File)) return error(400, "file is required");
        if (typeof text !== "string" || !text.trim()) return error(400, "a picture needs the words of the order with it");
        if (file.size > MAX_IMAGE_BYTES) return error(413, `the picture is ${file.size} bytes; the limit is ${MAX_IMAGE_BYTES}`);
        if (typeof id !== "string") return error(400, "id must be a UUID, the same on every retry");
        input = { clientId: id, text, ...(typeof via === "string" && via ? { via: saidVia(via) } : {}), image: { bytes: new Uint8Array(await file.arrayBuffer()) } };
      } else if (type === "application/json") {
        const body = await bodyFields(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "the body must be JSON { text, via?, id }");
        if (typeof body.id !== "string") return error(400, "id must be a UUID, the same on every retry");
        input = { clientId: body.id, text: typeof body.text === "string" ? body.text : "", ...(typeof body.via === "string" ? { via: saidVia(body.via) } : {}) };
      } else return error(415, "send JSON (words) or multipart form data (a picture and words)");
      const { order } = await service.submit(input);
      return json({ ok: true, url: orderUrl(order.id), label: orderLabel(order.id) });
    } catch (e) {
      if (e instanceof OrdersError) return error(e.status, e.message);
      throw e;
    }
  };
}
