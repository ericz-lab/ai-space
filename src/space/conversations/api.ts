import { boolean, decodeValue, mapping, optional, string } from "../decode.ts";
import { type Handler, error, json } from "../http.ts";
import { type TranscriptReads, openingResponse } from "./opening.ts";
import { ConversationError, type ConversationService, digestOf } from "./service.ts";
import type { ConversationPatch } from "./types.ts";

/**
 * The conversation list's routes (docs/unified-shell.md#as-built-the-record-beside-the-stores). The owner's alone:
 *
 *   GET   /api/conversations[?archived=1]   this machine's and its peers', newest activity first; the archived ones too when asked
 *   PATCH /api/conversations/:id            { title?, pinned?, archived?, read?: true }; a peer's id is one segment, encoded (`david%2F<uuid>`)
 *   GET   /api/conversations/watch[?open=]  server-sent events: `{"type":"changed"}` whenever the list changed; `open`, once for each: the conversations a visible page shows, which send no notification meanwhile
 *   GET   /api/conversations/:id/transcript  { seen, reads: [{ path, answer }] }: what the page would ask for next to show it, in one answer (openingResponse)
 *
 * and for a hub (`createPeerConversationRoutes`, mirrored by peers/serve.ts):
 *
 *   GET   /api/peer/conversations[?known=<digest>&open=<id>]   { digest, conversations }: this machine's own, the archived ones too, and its work from outside ai-space (`source: "outside"`, which an older hub leaves out); `unchanged` instead when the digest is still `known`
 *   PATCH /api/peer/conversations/:id
 */

const HEARTBEAT_MS = 20_000;
/** A hub reads the list every 5 s while someone looks at it there (peers.ts). */
const HUB_OPEN_MS = 15_000;
/** A page shows one conversation, or a few beside each other. */
const MAX_OPEN = 8;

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

const openIn = (req: Request) => new URL(req.url).searchParams.getAll("open").filter((id) => id && id.length <= 200).slice(0, MAX_OPEN);

const bodyOf = (req: Request) => req.json().catch(() => null);

export function createConversationRoutes(opts: { service: ConversationService; reads?: TranscriptReads; callerApp?: (req: Request) => Promise<string | null>; heartbeatMs?: number }): Routes {
  const { service } = opts;
  const owner = (h: Handler): Handler =>
    guarded(async (req, server) => (opts.callerApp && (await opts.callerApp(req)) !== null ? error(403, "conversations are the owner's") : h(req, server)));
  return {
    "/api/conversations": { GET: owner((req) => json(service.list({ archived: new URL(req.url).searchParams.get("archived") === "1" }))) },
    "/api/conversations/watch": { GET: owner((req) => watchResponse(service, openIn(req), opts.heartbeatMs)) },
    "/api/conversations/:id": { PATCH: owner(async (req) => json({ ok: true, conversation: await service.patch(req.params.id ?? "", patchOf(await bodyOf(req))) })) },
    ...(opts.reads ? { "/api/conversations/:id/transcript": { GET: owner((req, server) => openingResponse(service, opts.reads!, req, server)) } } : {}),
  };
}

/** What a hub reads and changes here; `allowApp` leaves out the apps its channel does not share (installed packages its connection may not talk with, and apps no longer here, which may have been one). */
export function createPeerConversationRoutes(service: ConversationService, allowApp: (app: string, req: Request) => boolean): Routes {
  const shared = (req: Request) => service.local().filter((c) => c.app === null || allowApp(c.app, req));
  return {
    "/api/peer/conversations": {
      GET: guarded((req) => {
        service.open.hold(openIn(req), HUB_OPEN_MS);
        const conversations = [...shared(req), ...service.outside()].map((c) => (service.open.has(c.id) ? { ...c, open: true as const } : c)).sort((a, b) => b.lastActiveAt - a.lastActiveAt);
        const digest = digestOf(conversations);
        return json(new URL(req.url).searchParams.get("known") === digest ? { ok: true, digest, unchanged: true } : { ok: true, digest, conversations });
      }),
    },
    "/api/peer/conversations/:id": {
      PATCH: guarded(async (req) => {
        const id = req.params.id ?? "";
        if (!shared(req).some((c) => c.id === id)) return error(404, "no such conversation");
        return json({ ok: true, conversation: await service.patchLocal(id, patchOf(await bodyOf(req))) });
      }),
    },
  };
}

function watchResponse(service: ConversationService, open: string[], heartbeatMs = HEARTBEAT_MS): Response {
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
      const left = service.open.look(open);
      const unwatch = service.watch(() => write('data: {"type":"changed"}\n\n'));
      stop = () => {
        clearInterval(beat);
        unwatch();
        left();
      };
      write(": watching\n\n"); // the headers go out with the first bytes
    },
    cancel: () => stop(),
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" } });
}
