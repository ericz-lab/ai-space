import { bearer } from "../auth/caller.ts";
import { bodyFields } from "../decode.ts";
import { type Handler, error, mayTakeLong } from "../http.ts";
import type { PeerHub } from "../peers/hub.ts";
import { execOf } from "./away-serve.ts";
import { awayName, awayOf } from "./away.ts";
import type { RunTokens } from "./run-tokens.ts";

/**
 * POST /api/away/exec   { app: "<app>@<machine>", command, stdin?, timeoutMs? }: one command of an app on another machine,
 * for that app's agent running here (away.ts), which sends it with `space app exec`. The answer is that machine's.
 *
 * Only a running turn of exactly that agent is served, by its run token: not another agent's, not the owner's, who
 * have their own ways there. A turn that may only plan runs nothing. Whether the person is asked first is the runtime's,
 * as for every command of a turn: `space app exec` is not among those it may run unasked.
 */
export function createAwayRoutes(opts: { tokens: Pick<RunTokens, "callerOf">; peers: Pick<PeerHub, "get"> }): Record<string, { POST: Handler }> {
  return {
    "/api/away/exec": {
      POST: async (req, server) => {
        const run = opts.tokens.callerOf(bearer(req));
        if (run === "stale") return error(401, "this turn has ended, and its run token with it");
        if (!run) return error(403, "only a running turn of the app's agent may do this, with its SPACE_RUN_TOKEN");
        const body = await bodyFields(req);
        const [mine = "", name = ""] = run.agent.split("/");
        const at = awayOf(mine);
        if (!at) return error(403, `${run.agent} runs where its app is: run the command itself`);
        if (body?.app !== mine) return error(403, `this conversation is with ${awayName(at)}, and runs commands of that app alone`);
        if (run.level === "plan") return error(403, `this turn may only plan: it runs nothing on ${at.peer}`);
        const exec = execOf(body);
        if (typeof exec === "string") return error(400, exec);
        const peer = opts.peers.get(at.peer);
        if (!peer) return error(404, `${at.peer} is not connected to this Space any more`);
        mayTakeLong(req, server);
        try {
          const res = await peer.request(`/api/peer/agents/${encodeURIComponent(at.app)}/${encodeURIComponent(name)}/exec`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(exec), signal: req.signal });
          return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
        } catch (e) {
          return error(502, `${at.peer} did not answer: ${(e as Error).message}`);
        }
      },
    },
  };
}
