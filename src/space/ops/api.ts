import { identify, isOperator } from "../auth/caller.ts";
import { type Fields, bodyFields } from "../decode.ts";
import { type Handler, error, json } from "../http.ts";
import type { OpsAnswer, OpsSettings } from "./types.ts";
import type { OpsWatch } from "./watch.ts";

/**
 * The watch over HTTP (docs/ops.md#routes).
 *
 *   GET   /api/ops            this machine's problems, resources and inspections, and each peer's; owner,
 *                             or an app with its SPACE_APP_TOKEN
 *   POST  /api/ops/scan       look now, then the same answer
 *   PATCH /api/ops/checks     { check, ignored?, sleeps? }: say nothing more about a check (a peer's as
 *                             `<peer>/<check>`, which this machine alone then keeps quiet about); a peer may sleep
 *   PATCH /api/ops/settings   { notify?, diskPercent?, memoryPercent?, cpuPercent? }
 */

export type OpsApiOptions = {
  watch: OpsWatch;
  /** This machine's name (`SPACE_NAME`). */
  name: string;
  token: string;
  appForToken?: (token: string) => Promise<string | undefined>;
};

const PERCENTS = ["diskPercent", "memoryPercent", "cpuPercent"] as const;

/** The settings a body names, checked; a string is the refusal. */
function settingsPatch(body: Fields): Partial<OpsSettings> | string {
  const out: Partial<OpsSettings> = {};
  for (const key of Object.keys(body)) if (key !== "notify" && !PERCENTS.some((k) => k === key)) return `unknown setting "${key}"`;
  if (body.notify !== undefined) {
    if (typeof body.notify !== "boolean") return "notify must be true or false";
    out.notify = body.notify;
  }
  for (const key of PERCENTS) {
    const v = body[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 50 || v > 100) return `${key} must be a whole number from 50 to 100`;
    out[key] = v;
  }
  return out;
}

export function createOpsRoutes(opts: OpsApiOptions): Record<string, Partial<Record<"GET" | "POST" | "PATCH", Handler>>> {
  const { watch } = opts;
  const answer = (): Response => json({ ok: true, name: opts.name, ...watch.view(), settings: watch.store.settings(), machines: watch.machines(), asOf: new Date().toISOString() } satisfies OpsAnswer);
  const owner = (h: Handler): Handler => (req, server) => (isOperator(req, opts.token) ? h(req, server) : error(401, "unauthorized"));
  return {
    "/api/ops": {
      GET: async (req) => ((await identify(req, opts)) ? answer() : error(401, "unauthorized")),
    },
    "/api/ops/scan": {
      POST: owner(async () => {
        await watch.scan();
        return answer();
      }),
    },
    "/api/ops/checks": {
      PATCH: owner(async (req) => {
        const body = await bodyFields(req);
        const check = body?.check;
        if (!body || typeof check !== "string" || !/^([\w.-]{1,64}\/)?(service|task|host|peer):\S{1,200}$/.test(check)) return error(400, "check must be the id of a check, such as service:notes, or <peer>/service:notes for a peer's");
        const { ignored, sleeps } = body;
        if (ignored === undefined && sleeps === undefined) return error(400, "give ignored or sleeps");
        if (ignored !== undefined && typeof ignored !== "boolean") return error(400, "ignored must be true or false");
        if (sleeps !== undefined && typeof sleeps !== "boolean") return error(400, "sleeps must be true or false");
        if (sleeps !== undefined && !check.startsWith("peer:")) return error(400, "only a peer may sleep");
        if (ignored !== undefined) watch.store.mark(check, "ignored", ignored, Date.now());
        if (sleeps !== undefined) watch.store.mark(check, "sleeps", sleeps, Date.now());
        return answer();
      }),
    },
    "/api/ops/settings": {
      PATCH: owner(async (req) => {
        const patch = settingsPatch((await bodyFields(req)) ?? {});
        if (typeof patch === "string") return error(400, patch);
        watch.store.saveSettings(patch);
        return answer();
      }),
    },
  };
}
