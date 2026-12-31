/**
 * How a Space route answers: the handler type a service's route table holds, and the JSON answer
 * every service's routes send (`json`) with its error form (`error`, `{ ok: false, error }`).
 *
 * The answer is `JSON.stringify(body)` with `content-type: application/json; charset=utf-8` and
 * `cache-control: no-store` (a panel's view of the Space is never served from a cache). Routes a
 * person reads with curl or the `space` command pass `pretty` for two-space indentation; `headers`
 * add to or replace the defaults. Pure: no Bun or Node imports.
 */

/** The request a route handler gets: Bun's `Request` with the path's `:params`. */
export type RouteRequest = Request & { params: Record<string, string> };

/** One route's handler. `server` is the Bun server, passed by `Bun.serve` to the handlers that need it. */
export type Handler = (req: RouteRequest, server?: unknown) => Response | Promise<Response>;

/** Lifts the server's limit on a silent connection for this request: making or removing a worktree may take minutes (worktrees/git.ts `CHECKOUT_TIMEOUT_MS`). */
export function mayTakeLong(req: Request, server: unknown): void {
  if (server && typeof server === "object" && "timeout" in server && typeof server.timeout === "function") server.timeout(req, 0);
}

export type JsonInit = {
  /** Default 200. */
  status?: number;
  /** Two-space indentation, for answers a person reads as they come. */
  pretty?: boolean;
  /** Added to the defaults, replacing one of the same name. */
  headers?: Record<string, string>;
};

const HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

/** `body` as a JSON answer; `init` is the status alone or the options above. */
export function json(body: unknown, init: number | JsonInit = 200): Response {
  const { status = 200, pretty = false, headers } = typeof init === "number" ? { status: init } : init;
  return new Response(JSON.stringify(body, null, pretty ? 2 : undefined), { status, headers: headers ? { ...HEADERS, ...headers } : HEADERS });
}

/** A refusal: `{ ok: false, error: message }` with `status`. */
export function error(status: number, message: string, init: Omit<JsonInit, "status"> = {}): Response {
  return json({ ok: false, error: message }, { ...init, status });
}
