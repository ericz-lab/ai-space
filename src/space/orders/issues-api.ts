import { bodyFields } from "../decode.ts";
import { topicView } from "./api.ts";
import { type IssueService, watchView } from "./issue-watch.ts";
import { IssueError } from "./issues.ts";
import type { OrdersService } from "./service.ts";
import type { OrdersStore } from "./store.ts";
import { OrdersError, orderLabel, orderUrl } from "./types.ts";

/**
 * HTTP surface of orders from GitHub issues (docs/orders.md#issues), the owner's only, like the other
 * orders routes. Literal paths under `/api/orders/`, so none reads as an order's id.
 *
 *   POST   /api/orders/from-issue        { issue, plan?, to? } → 201 { created: true, topic, order, issue } or 200 { created: false, topic, issue }
 *   GET    /api/orders/issues            { watches, gh: { state, detail } }
 *   POST   /api/orders/issues            { repo, label?, plan?, to?, every?, enabled? } → 201 { watch }
 *   PATCH  /api/orders/issues/:id        { label?, plan?, to?, every?, enabled? } → { watch }
 *   DELETE /api/orders/issues/:id
 *   POST   /api/orders/issues/poll       { id? } → { results }: poll one watch, or every enabled one, now
 */

type Handler = (req: Request & { params: Record<string, string> }) => Response | Promise<Response>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Routes = Record<string, Partial<Record<Method, Handler>>>;

export type IssueRoutesOptions = {
  issues: IssueService;
  /** `null` for the owner; anything else is refused. Absent: everyone is the owner. */
  callerApp?: (req: Request) => Promise<string | null>;
  orders: OrdersService;
  store: OrdersStore;
};

export function createIssueRoutes(opts: IssueRoutesOptions): Routes {
  const { issues } = opts;
  const owner =
    (h: Handler): Handler =>
    async (req) => {
      if (opts.callerApp && (await opts.callerApp(req)) !== null) return error(403, "orders are the owner's");
      try {
        return await h(req);
      } catch (e) {
        if (e instanceof IssueError) return json({ ok: false, error: e.message, state: e.state }, e.status);
        if (e instanceof OrdersError) return error(e.status, e.message);
        return error(400, (e as Error).message ?? String(e));
      }
    };
  const idOf = (req: { params: Record<string, string> }) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new IssueError(400, "the id must be a positive whole number");
    return id;
  };
  const body = async (req: Request) => {
    const b = await bodyFields(req);
    if (!b) throw new IssueError(400, "the body must be a JSON object");
    return b;
  };
  const view = (w: Parameters<typeof watchView>[0]) => watchView(w, issues.watches.seenCount(w.repo));
  // The topic as the orders routes name it beside something else: its lead and what it is.
  const plain = (id: number) => {
    const t = opts.store.topic(id)!;
    return topicView(t, { lead: opts.orders.leadView(t), queued: opts.store.queuedCount(t.id), runtime: opts.orders.sessionRuntime(t) });
  };

  return {
    "/api/orders/from-issue": {
      POST: owner(async (req) => {
        const r = await issues.fromIssue(await body(req));
        const order = r.order ? { id: r.order.id, label: orderLabel(r.order.id), url: orderUrl(r.order.id), topic: r.order.topicId } : null;
        return json({ ok: true, created: r.created, topic: plain(r.topic.id), order, issue: r.issue }, r.created ? 201 : 200);
      }),
    },
    "/api/orders/issues": {
      GET: owner(async () => json({ ok: true, watches: issues.list().map(view), gh: await issues.ghStatus() })),
      POST: owner(async (req) => json({ ok: true, watch: view(issues.add(await body(req))) }, 201)),
    },
    "/api/orders/issues/poll": {
      POST: owner(async (req) => {
        const b = await bodyFields(req);
        const id = b?.id === undefined || b.id === null ? undefined : Number(b.id);
        if (id !== undefined && (!Number.isInteger(id) || id <= 0)) throw new IssueError(400, "id must be a watch's id");
        return json({ ok: true, results: await issues.pollNow(id) });
      }),
    },
    "/api/orders/issues/:id": {
      PATCH: owner(async (req) => json({ ok: true, watch: view(issues.patch(idOf(req), await body(req))) })),
      DELETE: owner((req) => {
        issues.remove(idOf(req));
        return json({ ok: true });
      }),
    },
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

function error(status: number, message: string): Response {
  return json({ ok: false, error: message }, status);
}
