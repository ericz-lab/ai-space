import type { DevelopCli } from "./cli.ts";
import { DevelopError, type DevelopService } from "./service.ts";
import { json as routeJson, type Handler } from "../http.ts";

/**
 * The route of chat or CLI (docs/develop.md#chat-or-cli) besides the terminal's own: the owner's
 * only, like the page's other routes. Opening the CLI goes through the terminal's route and gate
 * (`POST /api/terminal/sessions { develop, cli: true }`, docs/terminal.md#a-develop-sessions-cli).
 *
 *   POST /api/develop/sessions/:id/cli/close   back to chat: the CLI ended, the chat caught up → { session }
 */

type Routes = Record<string, Partial<Record<"POST", Handler>>>;

// Every develop answer carries `ok`, false from status 400 on (docs/develop.md).
function json(body: unknown, status = 200): Response {
  return routeJson({ ok: status < 400, ...(body as object) }, status);
}

export function createDevelopCliRoutes(opts: { cli: DevelopCli; service: DevelopService; callerApp?: (req: Request) => Promise<string | null> }): Routes {
  return {
    "/api/develop/sessions/:id/cli/close": {
      POST: async (req) => {
        if (opts.callerApp && (await opts.callerApp(req)) !== null) return json({ error: "the Develop page is the owner's" }, 403);
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) return json({ error: `not an id: ${req.params.id}` }, 400);
        try {
          const s = opts.service.session(id);
          await opts.cli.close(id);
          return json({ session: await opts.service.view(opts.service.session(s.id)) });
        } catch (e) {
          if (e instanceof DevelopError) return json({ error: e.message }, e.status);
          return json({ error: (e as Error).message || String(e) }, 500);
        }
      },
    },
  };
}
