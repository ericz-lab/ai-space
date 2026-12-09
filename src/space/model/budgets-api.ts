import { bodyFields, decodeValue, mapping, nullable, number, string } from "../decode.ts";
import type { BudgetLimits, BudgetState, ModelBudgets } from "./budgets.ts";
import { APP_PATTERN } from "./types.ts";

/**
 * Daily budgets over HTTP (docs/model.md#budgets):
 *
 *   GET    /api/model/budgets                every budget with today's figures (apps may read them: what room is left)
 *   PUT    /api/model/budgets/space          { tokens?, costUsd?, timezone } the Space's budget, over every app's calls
 *   PUT    /api/model/budgets/apps/:app      the same for one app
 *   DELETE /api/model/budgets/space          remove a budget
 *   DELETE /api/model/budgets/apps/:app
 *
 * The writes are the owner's: the panel and the operator's command. An app's token is refused, so an
 * app cannot raise its own cap.
 */

/** A budget as the API shows it: instants as UTC ISO strings, the day as the local date it names. */
export function budgetView(s: BudgetState) {
  return {
    ...(s.app ? { app: s.app } : {}),
    ...(s.tokens !== undefined ? { tokens: s.tokens } : {}),
    ...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}),
    timezone: s.timezone,
    day: s.day,
    since: new Date(s.since).toISOString(),
    resetsAt: new Date(s.resetsAt).toISOString(),
    used: s.used,
    ...(s.exceeded ? { exceeded: s.exceeded } : {}),
    updatedAt: new Date(s.updatedAt).toISOString(),
  };
}

export type BudgetRoutesOptions = {
  budgets: ModelBudgets;
  /** Whether an app name is one this Space knows; a budget for an unknown app is refused (a typo would cap nothing). */
  knownApp: (app: string) => boolean;
  /** The app behind the request's token, null for the owner (agents/api.ts `callerAppOf`); writes need null. */
  callerApp?: (req: Request) => Promise<string | null>;
};

type Req = Request & { params: Record<string, string> };

/** The body of a PUT: `null` or an absent limit means none; unknown keys are refused. */
const decodeBody = (raw: unknown): BudgetLimits & { timezone: string } => {
  const doc = mapping(raw, "$", ["tokens", "costUsd", "timezone"]);
  const tokens = nullable(number)(doc.tokens, "$.tokens");
  const costUsd = nullable(number)(doc.costUsd, "$.costUsd");
  return { ...(tokens !== null ? { tokens } : {}), ...(costUsd !== null ? { costUsd } : {}), timezone: string(doc.timezone, "$.timezone") };
};

export function createBudgetRoutes(opts: BudgetRoutesOptions) {
  const { budgets } = opts;
  const owner = async (req: Request): Promise<Response | undefined> => (opts.callerApp && (await opts.callerApp(req)) !== null ? error(403, "budgets are set by the owner, not by an app") : undefined);
  const put = async (req: Request, app: string | undefined): Promise<Response> => {
    const refused = await owner(req);
    if (refused) return refused;
    if (app !== undefined && (!APP_PATTERN.test(app) || !opts.knownApp(app))) return error(404, `unknown app: ${app}`);
    try {
      const body = decodeValue(await bodyFields(req), decodeBody, "budget");
      budgets.set(app, body, body.timezone);
      return json({ ok: true, budget: budgetView(budgets.state(app)!) });
    } catch (e) {
      return error(400, (e as Error).message);
    }
  };
  const del = async (req: Request, app: string | undefined): Promise<Response> => {
    const refused = await owner(req);
    if (refused) return refused;
    return json({ ok: true, removed: budgets.clear(app) });
  };
  return {
    "/api/model/budgets": { GET: () => json({ ok: true, budgets: budgets.states().map(budgetView) }) },
    "/api/model/budgets/space": { PUT: (req: Req) => put(req, undefined), DELETE: (req: Req) => del(req, undefined) },
    "/api/model/budgets/apps/:app": { PUT: (req: Req) => put(req, req.params.app ?? ""), DELETE: (req: Req) => del(req, req.params.app ?? "") },
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

function error(status: number, message: string): Response {
  return json({ ok: false, error: message }, status);
}
