import { bearer } from "../auth/caller.ts";
import { DelegationError, type DelegationService } from "./delegations.ts";
import type { RunCaller, RunTokens } from "./run-tokens.ts";
import { bodyFields } from "../decode.ts";
import type { RaceService } from "./races.ts";
import { error, json, type Handler } from "../http.ts";

/**
 * The delegation routes (docs/orders.md#routes-and-commands). An agent's run reaches them
 * with its `SPACE_RUN_TOKEN` (the `space delegate` command sends it), and only for the delegations
 * of its own session; the owner (the panel) may read every delegation and stop one.
 *
 *   POST /api/delegations              run token   { to, brief, continue?, images?: [order id] } → { ok, delegation }; held open while the person is asked
 *   POST /api/delegations/:id/steer    run token   { message } → { ok: true } or { ok: false, reason: ended | unsupported | unreachable | unconfirmed, error }
 *   POST /api/delegations/:id/stop     token/owner → { ok, stopped, last, children? } (children: how many it started still run)
 *   GET  /api/delegations/:id          token/owner → { ok, delegation, notes, tail }
 *   GET  /api/delegations?session=     token/owner → { ok, delegations } (a token: its own session's, whatever is asked)
 *
 * Races (docs/orders.md#race), the same callers:
 *
 *   POST /api/delegations/races             run token   { to, models: [runtime/tier, ...], brief } → 201 { ok, race }
 *   GET  /api/delegations/races?session=    token/owner → { ok, races }
 *   GET  /api/delegations/races/:id         token/owner → { ok, race }
 *   POST /api/delegations/races/:id/stop    token/owner → { ok, stopped, racers: [{ id, stopped, last }] }
 *   POST /api/delegations/races/:id/pick    token/owner { delegation } → { ok, race, winner, losers }
 *
 * The routes check their callers themselves (the gate's `self` policy): a run token is not one of
 * the credentials the gate knows, and an app's token is refused here.
 */

export type DelegationApiOptions = {
  service: DelegationService;
  /** Races; absent: the race routes answer 404. */
  races?: RaceService;
  tokens: RunTokens;
  /** Undefined when the request is the owner's (a session, a device, the operator, or no gate at all); else the refusal. */
  owner: (req: Request) => Promise<Response | undefined>;
};

/** A start may wait for the person's answer, longer than the server lets a silent connection stay open. */
function waitForPerson(req: Request, server: unknown): void {
  if (server && typeof server === "object" && "timeout" in server && typeof server.timeout === "function") server.timeout(req, 0);
}

export function createDelegationRoutes(opts: DelegationApiOptions): Record<string, Partial<Record<"GET" | "POST", Handler>>> {
  /** The caller: a run (its token), the owner (null), or a refusal. */
  const who = async (req: Request, runOnly: boolean): Promise<RunCaller | null | Response> => {
    const t = bearer(req);
    const run = t ? opts.tokens.callerOf(t) : undefined;
    if (run === "stale") return error(401, "this run token is not valid any more: it works only while its turn runs");
    if (run) return run;
    if (runOnly) return error(403, "only an agent's turn may do this, with its SPACE_RUN_TOKEN; the person adds to a delegate in the delegate's own chat");
    return (await opts.owner(req)) ?? null;
  };
  const route =
    (runOnly: boolean, h: (req: Request & { params: Record<string, string> }, caller: RunCaller | null, server: unknown) => Response | Promise<Response>): Handler =>
    async (req, server) => {
      const caller = await who(req, runOnly);
      if (caller instanceof Response) return caller;
      try {
        return await h(req, caller, server);
      } catch (e) {
        if (e instanceof DelegationError) return json({ ok: false, error: e.message, ...(e.reason ? { reason: e.reason } : {}) }, e.status);
        return error(400, (e as Error).message ?? String(e));
      }
    };
  const idOf = (req: { params: Record<string, string> }) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new DelegationError(400, "the id must be a delegation's number");
    return id;
  };
  const races = () => {
    if (!opts.races) throw new DelegationError(404, "races are not offered on this Space");
    return opts.races;
  };
  const raceId = (req: { params: Record<string, string> }) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new DelegationError(400, "the id must be a race's number");
    return id;
  };
  return {
    "/api/delegations/races": {
      GET: route(false, async (req, caller) => json({ ok: true, races: await races().list(caller, new URL(req.url).searchParams.get("session")) })),
      POST: route(true, async (req, caller, server) => {
        const body = await bodyFields(req);
        if (!body) return error(400, "the body must be JSON { to, models, brief }");
        waitForPerson(req, server);
        const race = await races().begin(caller!, { to: typeof body.to === "string" ? body.to : "", models: body.models, brief: typeof body.brief === "string" ? body.brief : "" });
        return json({ ok: true, race }, 201);
      }),
    },
    "/api/delegations/races/:id": {
      GET: route(false, async (req, caller) => json({ ok: true, race: await races().read(caller, raceId(req)) })),
    },
    "/api/delegations/races/:id/stop": {
      POST: route(false, async (req, caller) => json({ ok: true, ...(await races().halt(caller, raceId(req))) })),
    },
    "/api/delegations/races/:id/pick": {
      POST: route(false, async (req, caller) => {
        const body = await bodyFields(req);
        const d = Number(typeof body?.delegation === "string" ? body.delegation.replace(/^#/, "") : body?.delegation);
        if (!Number.isInteger(d) || d <= 0) return error(400, "delegation must be the winning racer's delegation number");
        return json({ ok: true, ...(await races().pick(caller, raceId(req), d)) });
      }),
    },
    "/api/delegations": {
      GET: route(false, (req, caller) => json({ ok: true, delegations: opts.service.list(caller, new URL(req.url).searchParams.get("session")) })),
      POST: route(true, async (req, caller, server) => {
        const body = await bodyFields(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "the body must be JSON { to, brief, continue?, images? }");
        const cont = body.continue === undefined || body.continue === null ? undefined : Number(body.continue);
        if (cont !== undefined && !Number.isInteger(cont)) return error(400, "continue must be a delegation's number");
        waitForPerson(req, server);
        const delegation = await opts.service.begin(caller!, {
          to: typeof body.to === "string" ? body.to : "",
          brief: typeof body.brief === "string" ? body.brief : "",
          ...(cont !== undefined ? { continue: cont } : {}),
          ...(body.images !== undefined ? { images: body.images as number[] } : {}),
        });
        return json({ ok: true, delegation }, 201);
      }),
    },
    "/api/delegations/:id": {
      GET: route(false, async (req, caller) => {
        const delegation = opts.service.read(caller, idOf(req));
        return json({ ok: true, delegation, notes: delegation.notes, tail: (await opts.service.show(delegation.id)).tail });
      }),
    },
    "/api/delegations/:id/steer": {
      POST: route(true, async (req, caller) => {
        const body = await bodyFields(req);
        const r = await opts.service.say(caller!, idOf(req), typeof body?.message === "string" ? body.message : "");
        return json(r);
      }),
    },
    "/api/delegations/:id/stop": {
      POST: route(false, async (req, caller) => json({ ok: true, ...(await opts.service.halt(caller, idOf(req))) })),
    },
  };
}
