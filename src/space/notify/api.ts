import type { NotifyService } from "./engine.ts";
import { APP_MODES, Inbox, type InboxItem, type InboxReply, isAppMode, parseInboxFilter } from "./inbox.ts";
import { MAX_REPLY_TEXT, type ReplyOutcome, type ReplyPorts, type ReplyTarget, parseAnswer } from "./reply.ts";
import { parseChannelName, parseNotificationInput } from "./spec.ts";
import type { NotifyStore } from "./store.ts";
import { APP_PATTERN, type Delivery, type Notification } from "./types.ts";
import { OPERATOR, Unauthorized, identify, isOperator } from "../auth/caller.ts";
import { bodyFields } from "../decode.ts";
import { error as routeError, json as routeJson, type Handler } from "../http.ts";

/**
 * HTTP surface for notify, shaped as a Bun.serve `routes` table and merged
 * with the other Space routes by the entry point.
 *
 *   POST /api/notify                        send; 202 when queued, 200 with deliveries when `wait`
 *   GET  /api/notify/channels               every channel: name, kind, enabled, last sent, last error; no credentials
 *   POST /api/notify/channels/:name/test    send a test message to one channel (operator token only)
 *   GET  /api/notifications?app&limit       history, newest first, with deliveries
 *   GET  /api/notifications/:id             one notification and its deliveries
 *   GET  /api/inbox?app&filter&action&limit every app's notifications as threads, with read and done state,
 *                                           the summary, the quiet apps and the apps set off; filter: all, unread, open, done, focus
 *   GET  /api/inbox/watch                   server-sent events: `{"type":"inbox"}` after each notification stored and each change of read, done or quiet
 *   POST /api/inbox/mark                    { threads, read?, done? }: set or clear read and done
 *   POST /api/inbox/read-all                { app? }: mark every unread thread read
 *   GET  /api/inbox/thread?thread           one thread with its reply target now (what waits on the person) and its replies
 *   POST /api/inbox/reply                   { thread, text }: the text goes to the thread's reply target
 *   POST /api/inbox/answer                  { thread, run, request, decision, answers?, scope? }: answer what the target waits on (`scope: "session"` with allow, where the target takes it)
 *   POST /api/inbox/action                  { thread, action }: one of the thread's declared actions
 *   POST /api/inbox/quiet                   { app, quiet }: set an app to alerts only, or back to everything
 *   GET  /api/inbox/apps                    every app with notifications: its mode, how many are stored, the latest's time
 *   POST /api/inbox/mode                    { app, mode }: all, alerts (only its alerts and warnings) or off (none of it)
 *   GET, POST /api/inbox/asked-text         { on }: whether a notice of ai-space's own says what a waiting request asks
 *
 * The inbox routes carry no token, like the panel's layout: the panel's page is the caller and
 * the same-origin guard refuses another site's writes (docs/panel.md#trust-boundary).
 *
 * The sender is identified by its bearer token: an app's own `SPACE_APP_TOKEN`
 * maps to that app; the operator's `SPACE_API_TOKEN` (or no token at all when
 * none is configured) requires an explicit `app` in the body.
 */

export type NotifyApiOptions = {
  notify: NotifyService;
  store: NotifyStore;
  /** Operator token; empty disables the check for operator routes (rely on 127.0.0.1). */
  token?: string;
  /** Resolve an app's own token to its name. */
  appForToken?: (token: string) => Promise<string | undefined>;
  /** Where a reply goes, per kind of target (docs/notify.md#replying-from-the-inbox); a kind not given refuses replies. */
  replies?: ReplyPorts;
  /** Publish a `space/<name>` event: an action without reply text goes to its sender as `space/inbox.action`. */
  publish?: (name: string, data: Record<string, unknown>) => void;
  now?: () => number;
  /** How often the inbox's watch stream says it is alive; for tests. */
  heartbeatMs?: number;
};

type Routes = Record<string, Handler | Partial<Record<"GET" | "POST", Handler>>>;

export function createNotifyRoutes(opts: NotifyApiOptions): Routes {
  const { notify, store } = opts;
  const token = opts.token?.trim() ?? "";
  const inbox = new Inbox(store.db);
  const now = opts.now ?? Date.now;

  /** The thread a reply route names, with its target's port; an error response when there is none. */
  const threadOf = (body: Record<string, unknown>): { item: InboxItem } | Response => {
    const thread = typeof body.thread === "string" && body.thread.length <= 1000 ? body.thread : "";
    if (!thread) return error(400, "thread is required");
    const item = inbox.item(thread);
    if (!item) return error(404, "unknown thread");
    return { item };
  };
  const portOf = (target: ReplyTarget | undefined) => (target ? opts.replies?.[target.kind] : undefined);
  /** Keep what was done and how it went; a done thread is the person's answer given. */
  const record = (item: InboxItem, r: Pick<InboxReply, "kind" | "text" | "ok" | "result" | "how" | "order" | "url">): InboxReply => {
    const at = now();
    const kept = inbox.addReply({ thread: item.thread, notificationId: item.notificationId, at, ...r });
    if (r.ok && inbox.mark([item.thread], { done: true }, at)) store.changed();
    return kept;
  };
  const outcome = (item: InboxItem, kind: InboxReply["kind"], text: string, o: ReplyOutcome | { text: string; how: "event" | "answer" }) =>
    json({ ok: true, reply: replyView(record(item, { kind, text, ok: true, result: o.text, ...(o.how ? { how: o.how } : {}), ...("order" in o && o.order !== undefined ? { order: o.order } : {}), ...("url" in o && o.url ? { url: o.url } : {}) })), summary: inbox.summary() });
  const refused = (item: InboxItem, kind: InboxReply["kind"], text: string, e: unknown) => {
    const message = (e as Error).message ?? String(e);
    const status = typeof (e as { status?: unknown }).status === "number" ? (e as { status: number }).status : 409;
    return json({ ok: false, error: message, reply: replyView(record(item, { kind, text, ok: false, result: message })) }, status >= 400 && status < 600 ? status : 409);
  };
  const sendReply = async (item: InboxItem, kind: InboxReply["kind"], text: string, shown = text) => {
    const port = portOf(item.reply);
    if (!item.reply || !port) return error(409, "this notification takes no reply");
    try {
      return outcome(item, kind, shown, await port.reply(item.reply, text));
    } catch (e) {
      return refused(item, kind, shown, e);
    }
  };


  const operator =
    (h: Handler): Handler =>
    async (req) => {
      if (!isOperator(req, token)) return error(401, "unauthorized");
      try {
        return await h(req);
      } catch (e) {
        return error(400, (e as Error).message ?? String(e));
      }
    };

  /** Who is calling: the app behind an app token, or the operator (then `app` comes from the body). */
  const resolveApp = async (req: Request, body: Record<string, unknown>): Promise<string> => {
    const fromBody = (): string => {
      if (typeof body.app !== "string" || !APP_PATTERN.test(body.app)) throw new Error("app is required when calling with the operator token");
      return body.app;
    };
    const caller = await identify(req, { token, appForToken: opts.appForToken });
    if (!caller) throw new Unauthorized();
    return caller === OPERATOR ? fromBody() : caller.app;
  };

  return {
    "/api/notify": {
      POST: async (req) => {
        try {
          const body = await bodyFields(req);
          if (!body || typeof body !== "object") return error(400, "body must be a JSON object");
          const app = await resolveApp(req, body);
          const input = parseNotificationInput(body, app);
          const result = await notify.send(app, input);
          return json({ ok: true, notification: view(result.notification, result.deliveries) }, input.wait ? 200 : 202);
        } catch (e) {
          if (e instanceof Unauthorized) return error(401, "unauthorized");
          return error(400, (e as Error).message ?? String(e));
        }
      },
    },

    "/api/notify/channels": {
      GET: () => json({ ok: true, channels: notify.channelViews() }),
    },

    "/api/notify/channels/:name/test": {
      POST: operator(async (req) => {
        const name = parseChannelName(req.params.name, "channel");
        const result = await notify.testChannel(name);
        const failed = result.deliveries.find((d) => d.status !== "sent");
        return json({ ok: !failed, notification: view(result.notification, result.deliveries) }, failed ? 502 : 200);
      }),
    },

    "/api/notifications": {
      GET: (req) => {
        const url = new URL(req.url);
        const app = url.searchParams.get("app") ?? undefined;
        if (app !== undefined && !APP_PATTERN.test(app)) return error(400, "invalid app");
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const list = store.listNotifications({ app, limit: Number.isFinite(limit) ? limit : 50 });
        return json({ ok: true, notifications: list.map((n) => view(n, store.listDeliveries(n.id))) });
      },
    },

    "/api/inbox": {
      GET: (req) => {
        try {
          const url = new URL(req.url);
          const app = url.searchParams.get("app") || undefined;
          if (app !== undefined && !APP_PATTERN.test(app)) return error(400, "invalid app");
          const filter = parseInboxFilter(url.searchParams.get("filter"));
          const action = ["1", "true"].includes(url.searchParams.get("action") ?? "");
          const limit = Number(url.searchParams.get("limit") ?? 100);
          const { items, summary } = inbox.page({ app, filter, action, limit: Number.isFinite(limit) ? limit : 100 });
          return json({ ok: true, items: items.map(inboxView), summary, quiet: inbox.quiet(), muted: inbox.muted() });
        } catch (e) {
          return error(400, (e as Error).message ?? String(e));
        }
      },
    },

    "/api/inbox/watch": {
      GET: () => inboxWatch(store, opts.heartbeatMs),
    },

    "/api/inbox/mark": {
      POST: async (req) => {
        const body = await bodyFields(req);
        if (!body || typeof body !== "object") return error(400, "body must be a JSON object");
        const { threads, read, done } = body;
        if (!Array.isArray(threads) || !threads.length || threads.length > 500 || !threads.every((t) => typeof t === "string" && t.length <= 1000))
          return error(400, "threads must be a list of 1 to 500 thread ids");
        if (read !== undefined && typeof read !== "boolean") return error(400, "read must be a boolean");
        if (done !== undefined && typeof done !== "boolean") return error(400, "done must be a boolean");
        if (read === undefined && done === undefined) return error(400, "set read or done");
        const changed = inbox.mark(threads as string[], { read, done }, now());
        if (changed) store.changed();
        return json({ ok: true, changed, summary: inbox.summary() });
      },
    },

    "/api/inbox/read-all": {
      POST: async (req) => {
        const body = (await bodyFields(req)) ?? {};
        const app = body.app;
        if (app !== undefined && (typeof app !== "string" || !APP_PATTERN.test(app))) return error(400, "invalid app");
        const changed = inbox.readAll(now(), app as string | undefined);
        if (changed) store.changed();
        return json({ ok: true, changed, summary: inbox.summary() });
      },
    },

    "/api/inbox/thread": {
      GET: async (req) => {
        const thread = new URL(req.url).searchParams.get("thread") ?? "";
        const found = threadOf({ thread });
        if (found instanceof Response) return found;
        const { item } = found;
        const port = portOf(item.reply);
        let target: unknown = null;
        let targetError: string | undefined;
        if (item.reply && port) {
          try {
            const view = (await port.view(item.reply)) ?? null;
            // An approval's scopes only from a port that passes them on.
            target = view && !port.scoped ? { ...view, waiting: view.waiting.map(({ scopes: _, ...p }) => p) } : view;
            if (!target) targetError = "gone";
          } catch (e) {
            targetError = (e as Error).message ?? String(e);
          }
        }
        return json({ ok: true, item: inboxView(item), target, ...(targetError ? { targetError } : {}), canReply: Boolean(item.reply && port && target), replies: inbox.replies(item.thread).map(replyView) });
      },
    },

    "/api/inbox/reply": {
      POST: async (req) => {
        const body = await bodyFields(req);
        if (!body) return error(400, "body must be a JSON object");
        const found = threadOf(body);
        if (found instanceof Response) return found;
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) return error(400, "text is required");
        if (text.length > MAX_REPLY_TEXT) return error(413, `text is longer than ${MAX_REPLY_TEXT} characters`);
        return sendReply(found.item, "text", text);
      },
    },

    "/api/inbox/answer": {
      POST: async (req) => {
        const body = await bodyFields(req);
        if (!body) return error(400, "body must be a JSON object");
        const found = threadOf(body);
        if (found instanceof Response) return found;
        const { item } = found;
        const port = portOf(item.reply);
        if (!item.reply || !port) return error(409, "this notification takes no reply");
        const run = typeof body.run === "string" ? body.run : "";
        const request = typeof body.request === "string" ? body.request : "";
        if (!run || !request) return error(400, "run and request are required");
        let answer: ReturnType<typeof parseAnswer>;
        try {
          answer = parseAnswer(body);
        } catch (e) {
          return error(400, (e as Error).message);
        }
        // "Allow for this session" where the target passes the scope on; kept as `allow:session`.
        if (answer.scope && !port.scoped) return error(400, "this target answers an approval once: scope is not taken");
        const shown = answer.answers && Object.keys(answer.answers).length ? Object.values(answer.answers).flat().join(", ") : answer.scope ? `${answer.decision}:${answer.scope}` : answer.decision;
        try {
          const answered = answer.scope ? await port.answer(item.reply, run, request, answer.decision, answer.answers, answer.scope) : await port.answer(item.reply, run, request, answer.decision, answer.answers);
          if (!answered) return refused(item, "answer", shown, new Error("this request is no longer waiting for an answer"));
        } catch (e) {
          return refused(item, "answer", shown, e);
        }
        return outcome(item, "answer", shown, { text: answer.scope ? shown : answer.decision, how: "answer" });
      },
    },

    "/api/inbox/action": {
      POST: async (req) => {
        const body = await bodyFields(req);
        if (!body) return error(400, "body must be a JSON object");
        const found = threadOf(body);
        if (found instanceof Response) return found;
        const { item } = found;
        const action = item.actions?.find((a) => a.id === body.action);
        if (!action) return error(400, "unknown action");
        if (action.reply) return sendReply(item, "action", action.reply, action.id);
        if (!opts.publish) return error(503, "actions cannot be delivered here");
        try {
          opts.publish("inbox.action", { app: item.app, action: action.id, thread: item.thread, notification: item.notificationId, ...(item.key ? { key: item.key } : {}) });
        } catch (e) {
          return refused(item, "action", action.id, e);
        }
        return outcome(item, "action", action.id, { text: `sent to ${item.app}`, how: "event" });
      },
    },

    "/api/inbox/quiet": {
      POST: async (req) => {
        const body = await bodyFields(req);
        if (!body || typeof body !== "object") return error(400, "body must be a JSON object");
        const { app, quiet } = body;
        if (typeof app !== "string" || !APP_PATTERN.test(app)) return error(400, "invalid app");
        if (typeof quiet !== "boolean") return error(400, "quiet must be a boolean");
        const quietNow = inbox.setQuiet(app, quiet, now());
        store.changed();
        return json({ ok: true, quiet: quietNow, summary: inbox.summary() });
      },
    },

    "/api/inbox/asked-text": {
      GET: () => json({ ok: true, on: store.askedText() }),
      POST: async (req) => {
        const body = await bodyFields(req);
        if (typeof body?.on !== "boolean") return error(400, "on must be true or false");
        store.setAskedText(body.on);
        return json({ ok: true, on: store.askedText() });
      },
    },

    "/api/inbox/apps": {
      GET: () => json({ ok: true, apps: inbox.apps() }),
    },

    "/api/inbox/mode": {
      POST: async (req) => {
        const body = await bodyFields(req);
        if (!body || typeof body !== "object") return error(400, "body must be a JSON object");
        const { app, mode } = body;
        if (typeof app !== "string" || !APP_PATTERN.test(app)) return error(400, "invalid app");
        if (!isAppMode(mode)) return error(400, `mode must be one of ${APP_MODES.join(", ")}`);
        inbox.setMode(app, mode, now());
        store.changed();
        return json({ ok: true, app, mode, quiet: inbox.quiet(), muted: inbox.muted(), summary: inbox.summary() });
      },
    },

    "/api/notifications/:id": {
      GET: (req) => {
        const n = store.getNotification(req.params.id ?? "");
        if (!n) return error(404, `unknown notification: ${req.params.id}`);
        return json({ ok: true, notification: view(n, store.listDeliveries(n.id)) });
      },
    },
  };
}


/** The inbox's news as server-sent events: nothing but "it changed"; the page reads the list again. */
function inboxWatch(store: NotifyStore, heartbeatMs = 20_000): Response {
  const enc = new TextEncoder();
  let unwatch: (() => void) | null = null;
  let beat: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    clearInterval(beat);
    unwatch?.();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: string) => {
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          stop();
        }
      };
      beat = setInterval(() => write(": keepalive\n\n"), heartbeatMs);
      write(": watching\n\n"); // the headers go out with the first bytes
      unwatch = store.watch(() => write('data: {"type":"inbox"}\n\n'));
    },
    cancel: stop,
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" },
  });
}

export function view(n: Notification, deliveries: Delivery[]) {
  return {
    id: n.id,
    app: n.app,
    level: n.level,
    title: n.title,
    text: n.text,
    url: n.url,
    imageUrl: n.imageUrl,
    image: n.imagePath ? "uploaded" : n.imageUrl ? "link" : undefined,
    key: n.key,
    reply: n.reply,
    actions: n.actions,
    createdAt: new Date(n.createdAt).toISOString(),
    deliveries: deliveries.map((d) => ({
      channel: d.channel,
      status: d.status,
      attempts: d.attempts,
      error: d.lastError,
      providerId: d.providerId,
      sentAt: d.sentAt === undefined ? undefined : new Date(d.sentAt).toISOString(),
      updatedAt: new Date(d.updatedAt).toISOString(),
    })),
  };
}

function inboxView(i: InboxItem) {
  return {
    ...i,
    firstAt: new Date(i.firstAt).toISOString(),
    lastAt: new Date(i.lastAt).toISOString(),
    readAt: i.readAt === undefined ? undefined : new Date(i.readAt).toISOString(),
    doneAt: i.doneAt === undefined ? undefined : new Date(i.doneAt).toISOString(),
  };
}

function replyView(r: InboxReply) {
  return { ...r, at: new Date(r.at).toISOString() };
}

// These routes answer pretty-printed JSON, as they always have: people read them with curl.
const json = (body: unknown, status = 200) => routeJson(body, { status, pretty: true });
const error = (status: number, message: string) => routeError(status, message, { pretty: true });
