import { boolean, decodeValue, mapping, optional, string } from "../decode.ts";
import { type Handler, error, json } from "../http.ts";
import { ConversationError, type ConversationService } from "./service.ts";
import type { ConversationPatch } from "./types.ts";

/**
 * The conversation list's routes (docs/unified-shell.md#as-built-the-record-beside-the-stores). The owner's alone:
 *
 *   GET   /api/conversations[?archived=1]   this machine's and its peers', newest activity first; the archived ones too when asked
 *   PATCH /api/conversations/:id            { title?, pinned?, archived?, read?: true }; a peer's id is one segment, encoded (`david%2F<uuid>`)
 *   GET   /api/conversations/watch          server-sent events: `{"type":"changed"}` whenever the list changed
 */

const HEARTBEAT_MS = 20_000;

type Routes = Record<string, Partial<Record<"GET" | "PATCH", Handler>>>;

function patchOf(raw: unknown): ConversationPatch {
  const f = decodeValue(raw, (v, path) => mapping(v, path, ["title", "pinned", "archived", "read"]), "the change");
  const title = optional(string)(f.title, "title");
  if (title !== undefined && !title.trim()) throw new ConversationError(400, "title must not be empty");
  const pinned = optional(boolean)(f.pinned, "pinned"), archived = optional(boolean)(f.archived, "archived");
  if (f.read !== undefined && f.read !== true) throw new ConversationError(400, "read must be true");
  return { ...(title !== undefined ? { title } : {}), ...(pinned !== undefined ? { pinned } : {}), ...(archived !== undefined ? { archived } : {}), ...(f.read !== undefined ? { read: true } : {}) };
}

const guarded =
  (h: Handler): Handler =>
  async (req, server) => {
    try {
      return await h(req, server);
    } catch (e) {
      // An OrdersError and a DevelopError carry their status too.
      const status = e instanceof Error && "status" in e && typeof e.status === "number" ? e.status : 400;
      return error(status, e instanceof Error ? e.message : String(e));
    }
  };

const bodyOf = (req: Request) => req.json().catch(() => null);

export function createConversationRoutes(opts: { service: ConversationService; callerApp?: (req: Request) => Promise<string | null>; heartbeatMs?: number }): Routes {
  const { service } = opts;
  const owner = (h: Handler): Handler =>
    guarded(async (req, server) => (opts.callerApp && (await opts.callerApp(req)) !== null ? error(403, "conversations are the owner's") : h(req, server)));
  return {
    "/api/conversations": { GET: owner((req) => json(service.list({ archived: new URL(req.url).searchParams.get("archived") === "1" }))) },
    "/api/conversations/watch": { GET: owner(() => watchResponse(service, opts.heartbeatMs)) },
    "/api/conversations/:id": { PATCH: owner(async (req) => json({ ok: true, conversation: await service.patch(req.params.id ?? "", patchOf(await bodyOf(req))) })) },
  };
}

function watchResponse(service: ConversationService, heartbeatMs = HEARTBEAT_MS): Response {
  const enc = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: string) => {
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          stop();
        }
      };
      const beat = setInterval(() => write(": keepalive\n\n"), heartbeatMs);
      const unwatch = service.watch(() => write('data: {"type":"changed"}\n\n'));
      stop = () => {
        clearInterval(beat);
        unwatch();
      };
      write(": watching\n\n"); // the headers go out with the first bytes
    },
    cancel: () => stop(),
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" } });
}
