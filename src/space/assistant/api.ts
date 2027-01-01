import { awayOf } from "../agents/away.ts";
import { bodyFields } from "../decode.ts";
import { error, json, type Handler } from "../http.ts";
import { effectiveChoice, machinesFor, pickError, type OptionSources } from "./options.ts";
import type { AssistantChoices } from "./store.ts";

/**
 * The assistant's choices (docs/assistant.md#choices-and-options), shaped as a Bun.serve `routes` table.
 *
 *   GET /api/assistant/options?app=&agent=   { machines, choice, picked, effective }: where the app agent's chat may run,
 *                                            the models each machine offers, the stored pick, the models picked
 *                                            by machine that can still answer, and what is in effect
 *   PUT /api/assistant/choice                { app, agent, machine, model } store the pick (null or "" = this machine,
 *                                            the default model; both = no pick) → the options as GET answers them
 *
 * The owner reads and writes any agent's pick; an app's token only its own agents'.
 */

export type AssistantApiOptions = OptionSources & {
  choices: AssistantChoices;
  /** As agents/api.ts takes it: `null` for the owner, an app's name for its token, `""` for any other credential. Absent: everyone is the owner. */
  callerApp?: (req: Request) => Promise<string | null>;
};

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/i;
/** An app here, or one of another machine whose agent runs here (agents/away.ts). */
const appName = (v: string) => NAME_RE.test(v) || awayOf(v) !== undefined;

export function createAssistantRoutes(opts: AssistantApiOptions): Record<string, Partial<Record<"GET" | "PUT", Handler>>> {
  /** The refusal for a caller that may not reach `app`'s agents, or undefined. */
  const refused = async (req: Request, app: string): Promise<Response | undefined> => {
    const caller = opts.callerApp ? await opts.callerApp(req) : null;
    if (caller === null || caller === app) return undefined;
    return error(403, caller ? "an app may reach only its own agents' choices" : "unknown credential");
  };
  const answer = (app: string, agent: string) => {
    const machines = machinesFor(opts, app, agent);
    if (!machines.length) return undefined;
    const stored = opts.choices.get(app, agent);
    // One that left a machine, or cannot answer there now, is not what a new conversation begins with.
    const picked = Object.fromEntries(Object.entries(opts.choices.models(app, agent)).filter(([machine, model]) => !pickError(machines, { machine, model })));
    return { ok: true, app, agent, machines, choice: stored ?? null, picked, effective: effectiveChoice(machines, stored) };
  };
  return {
    "/api/assistant/options": {
      GET: async (req) => {
        const q = new URL(req.url).searchParams;
        const app = q.get("app") ?? "";
        const agent = q.get("agent") ?? "";
        if (!appName(app) || !NAME_RE.test(agent)) return error(400, "app and agent are required");
        const no = await refused(req, app);
        if (no) return no;
        const body = answer(app, agent);
        return body ? json(body) : error(404, `unknown agent: ${app}/${agent}`);
      },
    },
    "/api/assistant/choice": {
      PUT: async (req) => {
        const body = await bodyFields(req);
        if (!body) return error(400, "body must be a JSON object");
        const { app, agent, machine = null, model = null } = body;
        if (typeof app !== "string" || !appName(app) || typeof agent !== "string" || !NAME_RE.test(agent)) return error(400, "app and agent are required");
        if ((machine !== null && typeof machine !== "string") || (model !== null && typeof model !== "string")) return error(400, "machine and model must be strings or null");
        const no = await refused(req, app);
        if (no) return no;
        const machines = machinesFor(opts, app, agent);
        if (!machines.length) return error(404, `unknown agent: ${app}/${agent}`);
        const pick = { machine: machine ?? "", model: model ?? "" };
        const why = pickError(machines, pick);
        if (why) return error(400, why);
        opts.choices.set(app, agent, pick);
        return json(answer(app, agent));
      },
    },
  };
}
