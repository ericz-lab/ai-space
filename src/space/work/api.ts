import type { ConversationView } from "../conversations/types.ts";
import { boolean, decodeValue, fields, optional, string } from "../decode.ts";
import { type Handler, error, json } from "../http.ts";
import { MAX_REPLY_TEXT, parseAnswer } from "../notify/reply.ts";
import { type WorkAnswer, WorkError } from "./asks.ts";
import type { WorkNotices } from "./notices.ts";
import type { WorkService } from "./service.ts";
import type { WorkNotify } from "./types.ts";

/**
 * The routes of the work on every machine (docs/work.md). The owner's alone:
 *
 *   GET  /api/work[?counts=1]      what waits, runs and ended lately; the counts alone for a locked screen
 *   GET  /api/work/:id             one conversation and all it asks, read on its machine; a peer's id is one segment, encoded
 *   POST /api/work/:id/answer      { run, request, shown, decision, answers?, scope?, message? }; refused with a `code` when it is not what was shown
 *   GET  /api/work/notify          { on }: whether conversations of other machines are told of here
 *   PUT  /api/work/notify          { on }
 *
 * and for a hub (`createPeerWorkRoutes`, mirrored by peers/serve.ts):
 *
 *   GET  /api/peer/conversations/:id/asks
 *   POST /api/peer/conversations/:id/answer
 */

type Routes = Record<string, Partial<Record<"GET" | "POST" | "PUT", Handler>>>;

const guarded =
  (h: Handler): Handler =>
  async (req, server) => {
    try {
      return await h(req, server);
    } catch (e) {
      if (e instanceof WorkError) return json({ ok: false, code: e.code, error: e.message }, e.status);
      return error(400, e instanceof Error ? e.message : String(e));
    }
  };

function answerOf(raw: unknown): WorkAnswer {
  const f = fields(raw, "the answer");
  const said = parseAnswer(f);
  const message = optional(string)(f.message, "message")?.trim();
  if (message !== undefined && (said.decision !== "deny" || !message || message.length > MAX_REPLY_TEXT)) throw new Error(`message goes with a refusal: text of at most ${MAX_REPLY_TEXT} characters`);
  return { run: string(f.run, "run"), request: string(f.request, "request"), shown: string(f.shown, "shown"), ...said, ...(message !== undefined ? { message } : {}) };
}

const told = (notices: Pick<WorkNotices, "on">): Response => json({ ok: true, on: notices.on() } satisfies WorkNotify);

const bodyOf = (req: Request) => req.json().catch(() => null);

export function createWorkRoutes(opts: { service: WorkService; notices: Pick<WorkNotices, "on" | "turn">; callerApp?: (req: Request) => Promise<string | null> }): Routes {
  const { service, notices } = opts;
  const owner = (h: Handler): Handler =>
    guarded(async (req, server) => (opts.callerApp && (await opts.callerApp(req)) !== null ? error(403, "the work is the owner's") : h(req, server)));
  return {
    "/api/work": { GET: owner((req) => json(new URL(req.url).searchParams.get("counts") === "1" ? service.glance() : service.list())) },
    "/api/work/notify": {
      GET: owner(() => told(notices)),
      PUT: owner(async (req) => {
        notices.turn(boolean(fields(await bodyOf(req), "the setting").on, "on"));
        return told(notices);
      }),
    },
    "/api/work/:id": { GET: owner(async (req) => json(await service.detail(req.params.id ?? ""))) },
    "/api/work/:id/answer": { POST: owner(async (req) => json(await service.answer(req.params.id ?? "", decodeValue(await bodyOf(req), answerOf, "the answer")))) },
  };
}

/** What a hub reads and answers here; `allowApp` as for the conversation list (conversations/api.ts). */
export function createPeerWorkRoutes(service: WorkService, allowApp: (app: string, req: Request) => boolean): Routes {
  const shared = (req: Request) => (c: ConversationView) => c.app === null || allowApp(c.app, req);
  return {
    "/api/peer/conversations/:id/asks": { GET: guarded((req) => json({ ok: true, requests: service.asked(req.params.id ?? "", shared(req)) })) },
    "/api/peer/conversations/:id/answer": { POST: guarded(async (req) => json(await service.answerHere(req.params.id ?? "", decodeValue(await bodyOf(req), answerOf, "the answer"), shared(req)))) },
  };
}
