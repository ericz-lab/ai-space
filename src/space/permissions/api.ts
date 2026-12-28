import { DecodeError, type Decoder, bodyFields, fail, fields, isFields, oneOf } from "../decode.ts";
import { type Handler, error, json } from "../http.ts";
import type { PermissionService } from "./service.ts";
import { LEVELS, type Policy, SWITCHES, SWITCH_VALUES, type Scope } from "./types.ts";

/**
 * GET /api/permissions                              `PermissionsView`: the Space's values, the exceptions, what could be one
 * PUT /api/permissions            {scope, policy}   set the fields `policy` names (null: as the scope above); answers the view
 * GET /api/permissions/resolve    ?agent=&project=  { ok, resolved }: what a new conversation starts with
 *
 * The owner's alone: an app's token, and a turn's run token, are refused (403), so an agent never changes what it may do.
 */
export function createPermissionRoutes(opts: { service: PermissionService; callerApp: (req: Request) => Promise<string | null> }): Record<string, Partial<Record<"GET" | "PUT", Handler>>> {
  const { service } = opts;
  const owner = ownerOnly(opts.callerApp);
  return {
    "/api/permissions": {
      GET: owner(async () => json(await service.view())),
      PUT: owner(async (req) => {
        const body = await bodyFields(req);
        if (!body) return error(400, "the body must be { scope, policy }");
        const scope = scopeOf(body.scope, "scope");
        const policy = policyOf(body.policy, "policy");
        if (!(await service.knows(scope))) return error(404, `no ${scope.kind} ${scope.ref} on this Space`);
        service.set(scope, policy);
        return json(await service.view());
      }),
    },
    "/api/permissions/resolve": {
      GET: owner((req) => {
        const at = placeOf(req);
        return at instanceof Response ? at : json({ ok: true, resolved: service.resolve(at) });
      }),
    },
  };
}

/** The same question from a hub whose person begins a conversation here (docs/peers.md): the level alone, and nothing to set. */
export function createPeerPermissionRoutes(service: Pick<PermissionService, "resolve">): Record<string, Partial<Record<"GET", Handler>>> {
  return {
    "/api/permissions/resolve": {
      GET: (req) => {
        const at = placeOf(req);
        return at instanceof Response ? at : json({ ok: true, resolved: { level: service.resolve(at).level } });
      },
    },
  };
}

function placeOf(req: Request): { agent: string; project?: number } | Response {
  const q = new URL(req.url).searchParams;
  const agent = q.get("agent");
  if (!agent) return error(400, "agent is required: <app>/<agent>");
  const project = q.get("project");
  if (project !== null && !/^[1-9]\d{0,14}$/.test(project)) return error(400, "project must be a Develop project's id");
  return { agent, ...(project !== null ? { project: Number(project) } : {}) };
}

/** Around each route of a permission: an app's token is refused, a body that does not read is a 400. */
export const ownerOnly = (callerApp: (req: Request) => Promise<string | null>) => (h: Handler): Handler => async (req) => {
  if ((await callerApp(req)) !== null) return error(403, "permissions are the owner's to see and to set");
  try {
    return await h(req);
  } catch (e) {
    if (e instanceof DecodeError) return error(400, e.message);
    throw e;
  }
};

const scopeOf: Decoder<Scope> = (raw, path) => {
  const f = fields(raw, path);
  const kind = oneOf(["space", "agent", "app", "project"])(f.kind, `${path}.kind`);
  const ref = kind === "space" ? "" : f.ref;
  if (typeof ref !== "string" || ref.length > 200 || (kind !== "space" && !ref)) return fail(`${path}.ref`, "must name the agent, the app or the project");
  return { kind, ref };
};

/** The fields to change; an unknown one is refused, so a misspelt switch is not taken for "unchanged". */
const policyOf: Decoder<Partial<Policy>> = (raw, path) => {
  if (!isFields(raw)) return fail(path, "must be an object");
  const out: Partial<Policy> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "level") out.level = value === null ? null : oneOf(LEVELS)(value, `${path}.level`);
    else {
      const name = oneOf(SWITCHES)(key, `${path} field`);
      out[name] = value === null ? null : oneOf(SWITCH_VALUES)(value, `${path}.${name}`);
    }
  }
  return out;
};
