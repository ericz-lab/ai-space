import type { RunCaller } from "../agents/run-tokens.ts";
import { bearer, markOwner } from "../auth/caller.ts";
import { type Handler, type RouteRequest, error, json } from "../http.ts";
import type { Allowed, AskingRun } from "./service.ts";
import type { SwitchName } from "./types.ts";

/**
 * The owner's routes an agent's turn may call too, when a switch lets it (docs/permissions.md#switches):
 * a request with the turn's run token (`SPACE_RUN_TOKEN`) is held to the agent's switch, asking the
 * person when it says so, and then goes on as the owner's. Every other request must be the owner's, as
 * before. The routes are served under the gate's `self` policy, which otherwise turns a run token away.
 */

/** What a turn's request asks the person: the question, or the answer of a request that would fail anyway. */
type Question = { title: string; detail?: string } | Response;
/** A method with no rule is the owner's alone. */
export type RunRule = { needs: SwitchName; ask: (req: RouteRequest) => Question | Promise<Question> };
/** By route and method: `{ "/api/studio/apps": { POST: … } }`. */
export type RunRules = Record<string, Record<string, RunRule>>;

export type RunGateOptions = {
  tokens: { callerOf(token: string): RunCaller | "stale" | undefined };
  allow: (run: AskingRun, name: SwitchName, ask: { title: string; detail?: string }, gone: AbortSignal) => Promise<Allowed>;
  /** The Develop project a run works in. */
  projectOf?: (runId: string) => number | undefined;
  /** Undefined for the owner, else the refusal. */
  owner: (req: Request) => Promise<Response | undefined>;
};

const turns = new WeakMap<Request, () => boolean>();

/** Whether the request came from a turn that is over by now: work that waited for its place must not begin. */
export const turnEnded = (req: Request): boolean => turns.get(req)?.() === false;

/** Of `table`, the routes `rules` names, open to a turn by its rule. */
export function openToRuns(table: Record<string, unknown>, rules: RunRules, opts: RunGateOptions): Record<string, Record<string, Handler>> {
  return Object.fromEntries(
    Object.entries(rules).map(([path, byMethod]) => {
      const handlers = table[path];
      if (!handlers || typeof handlers !== "object") throw new Error(`no route ${path} to open to runs`);
      for (const m of Object.keys(byMethod)) if (!(m in handlers)) throw new Error(`no route ${m} ${path} to open to runs`);
      return [path, Object.fromEntries(Object.entries(handlers).map(([m, h]) => [m, guarded(h, byMethod[m], opts)]))];
    }),
  );
}

function guarded(h: Handler, rule: RunRule | undefined, opts: RunGateOptions): Handler {
  return async (req, server) => {
    const token = bearer(req);
    const run = opts.tokens.callerOf(token);
    // First: with no operator token configured, any other bearer would pass for the operator's (auth/caller.ts).
    if (run === "stale") return error(401, "this turn has ended, and its run token with it");
    if (!run) return (await opts.owner(req)) ?? h(req, server);
    if (!rule) return error(403, "this is the person's to do, not a turn's");
    const question = await rule.ask(req);
    if (question instanceof Response) return question;
    const project = opts.projectOf?.(run.runId);
    const r = await opts.allow({ agent: run.agent, runId: run.runId, ...(project !== undefined ? { project } : {}) }, rule.needs, question, req.signal);
    if (!r.ok) return json({ ok: false, error: r.error, permission: r.reason }, r.reason === "waiting" ? 409 : 403);
    turns.set(req, () => typeof opts.tokens.callerOf(token) === "object");
    markOwner(req);
    return h(req, server);
  };
}
