import { createPageGate, fromPage, type PageGateOptions } from "../assistant/page-gate.ts";
import { shellNamed } from "../app-bar.ts";
import { bodyFields } from "../decode.ts";
import { type Handler, error, json } from "../http.ts";
import { answered, talkInput } from "./api.ts";
import type { TalkService } from "./service.ts";
import { TALK_SCRIPT } from "./types.ts";

/**
 * An app's page and the conversations of its app, on the app's own origin (docs/talks.md#on-the-page):
 *
 * GET  /_space/talk.js     `window.spaceTalk`; static but for the panel's address, the app and who may frame it
 * POST /_space/talks       { ref, title, text, project?, agent? }: { ok, talk }
 *
 * The app is the router's (or the package gateway's) word, never the page's, and a person the access layer signed in
 * is behind the request, as for the assistant (assistant/page-gate.ts). The person is asked all the same.
 */

const TALKS = "/_space/talks";
/** Where the bundle has the panel's address put in. */
export const PANEL_SLOT = "%SPACE_PANEL%";
/** Where it has the app's name put in, and the origin of the panel its frame was made for. */
export const APP_SLOT = "%SPACE_APP%", EMBEDDER_SLOT = "%SPACE_EMBEDDER%";

export type TalkPageOptions = Omit<PageGateOptions, "what"> & {
  service: TalkService;
  script: () => Promise<string>;
  /** The panel's address, for a page opened outside the shell. */
  base: string;
};

export function createTalkPageRoutes(opts: TalkPageOptions): {
  routes: Record<string, Partial<Record<"GET" | "POST", Handler>>>;
  /** A request the package gateway took: `app` is a package of this Space, null for one from a connection. */
  gateway: (app: string | null, req: Request, embedder?: string) => Promise<Response>;
} {
  const { fromGateway, appOf, noPerson } = createPageGate({ ...opts, what: "conversations" });
  const script = async (base: string, app: string, embedder = "") => new Response((await opts.script()).replaceAll(PANEL_SLOT, base).replaceAll(APP_SLOT, app).replaceAll(EMBEDDER_SLOT, embedder), { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" } });
  const ownApp = (req: Request) => {
    const app = appOf(req);
    return app instanceof Response ? "" : app;
  };
  const start = async (req: Request): Promise<Response> => {
    const app = appOf(req);
    if (app instanceof Response) return app;
    if (!fromPage(req, true)) return error(403, "cross-origin request refused: only the app's own page starts its conversations");
    const why = noPerson(req, app);
    if (why) return error(401, why);
    return answered(async () => json({ ok: true, talk: await opts.service.start(app, talkInput(await bodyFields(req), ["ref", "title", "text", "project", "agent"])) }));
  };
  return {
    routes: { [TALK_SCRIPT]: { GET: (req) => script(opts.base, ownApp(req), shellNamed(req)) }, [TALKS]: { POST: start } },
    gateway: async (app, req, embedder) => {
      const path = new URL(req.url).pathname;
      // A connection's app started its conversations on its own Space, whose panel this is not.
      if (path === TALK_SCRIPT && req.method === "GET") return script(app === null ? "" : opts.base, app ?? "", embedder);
      if (path !== TALKS || app === null) return new Response("Not found", { status: 404 });
      if (req.method !== "POST") return error(405, "method not allowed");
      fromGateway.set(req, app);
      return start(req);
    },
  };
}
