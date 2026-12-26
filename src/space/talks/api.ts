import { isAbsolute } from "node:path";
import { DecodeError, type Fields, bodyFields, fail, fields, integer, oneOf, text } from "../decode.ts";
import { DevelopError } from "../develop/service.ts";
import { type Handler, error, json } from "../http.ts";
import { LEVELS, SWITCH_VALUES } from "../permissions/types.ts";
import { TalkError, type TalkInput, type TalkService } from "./service.ts";

/**
 * The conversations an app starts (docs/talks.md#routes), with its `SPACE_APP_TOKEN`:
 *
 * GET  /api/talks                  ?ref=   { ok, talks }: this app's, newest first
 * POST /api/talks                  { ref, title, text, project?, agent?, model?, permission? }: { ok, talk }
 * POST /api/talks/:id/messages     { text }: { ok, talk }
 *
 * and what the person lets each app do, the owner's alone:
 *
 * GET  /api/permissions/talks      `TalkGrantsView`
 * PUT  /api/permissions/talks      { app, project, value }: answers the view
 */

export const MAX_TEXT = 20_000;
const KEYS = ["ref", "title", "text", "project", "agent", "model", "permission"] as const;

/** What an app or its page sends; an unknown field is refused, so a misspelt `permission` is not taken for none. */
export function talkInput(raw: Fields | null, keys: readonly (typeof KEYS)[number][] = KEYS): TalkInput {
  const f = fields(raw, "body");
  const extra = Object.keys(f).find((k) => !(keys as readonly string[]).includes(k));
  if (extra) fail(extra, `is not one of ${keys.join(", ")}`);
  const one = <T>(key: (typeof KEYS)[number], read: (v: unknown) => T) => (f[key] === undefined || f[key] === null ? {} : { [key]: read(f[key]) });
  return {
    ref: text(f.ref, "ref", 200),
    title: text(f.title, "title", 200),
    text: messageText(f.text),
    ...one("project", (v) => (typeof v === "string" && isAbsolute(v) ? text(v, "project", 1000) : fail("project", "must be the absolute path of a Develop project"))),
    ...one("agent", (v) => text(v, "agent", 200)),
    ...one("model", (v) => text(v, "model", 200)),
    ...one("permission", (v) => oneOf(LEVELS)(v, "permission")),
  };
}

export function messageText(raw: unknown): string {
  const said = typeof raw === "string" ? raw.trim() : "";
  return said && said.length <= MAX_TEXT ? said : fail("text", `must be the message (at most ${MAX_TEXT} characters)`);
}

/** The refusals of a call as answers. */
export async function answered(call: () => Promise<Response>): Promise<Response> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof DecodeError) return error(400, e.message);
    if (e instanceof TalkError || e instanceof DevelopError) return error(e.status, e.message);
    throw e;
  }
}

export function createTalkRoutes(opts: { service: TalkService; callerApp: (req: Request) => Promise<string | null> }): Record<string, Partial<Record<"GET" | "POST", Handler>>> {
  const { service } = opts;
  const app = (h: (app: string, req: Parameters<Handler>[0]) => Promise<Response>): Handler => async (req) => {
    const caller = await opts.callerApp(req);
    if (caller === null) return error(403, "for apps, with their SPACE_APP_TOKEN: a person starts a conversation in Space");
    if (!caller) return error(401, "unknown token");
    return answered(() => h(caller, req));
  };
  return {
    "/api/talks": {
      GET: app(async (name, req) => json({ ok: true, talks: service.list(name, new URL(req.url).searchParams.get("ref")) })),
      POST: app(async (name, req) => json({ ok: true, talk: await service.start(name, talkInput(await bodyFields(req))) })),
    },
    "/api/talks/:id/messages": {
      POST: app(async (name, req) => json({ ok: true, talk: await service.write(name, req.params.id ?? "", messageText((await bodyFields(req))?.text)) })),
    },
  };
}

export function createTalkGrantRoutes(opts: { service: TalkService; callerApp: (req: Request) => Promise<string | null> }): Record<string, Partial<Record<"GET" | "PUT", Handler>>> {
  const { service } = opts;
  const owner = (h: Handler): Handler => async (req) => ((await opts.callerApp(req)) === null ? answered(async () => h(req)) : error(403, "permissions are the owner's to see and to set"));
  return {
    "/api/permissions/talks": {
      GET: owner(() => json(service.grants())),
      PUT: owner(async (req) => {
        const f = fields(await bodyFields(req), "body");
        const project = f.project === null || f.project === undefined ? null : integer(f.project, "project", 1);
        service.setGrant(text(f.app, "app", 200), project, oneOf(SWITCH_VALUES)(f.value, "value"));
        return json(service.grants());
      }),
    },
  };
}
