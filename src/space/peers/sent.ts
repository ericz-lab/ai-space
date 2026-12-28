import { type SentMessages, type Taken, requestIdIn } from "../agents/sent.ts";
import { bodyFields, fieldsOrNull } from "../decode.ts";
import { SESSIONS, sessionMade } from "../develop/api.ts";
import { error, json } from "../http.ts";
import type { PeerHandler } from "./api.ts";

/**
 * A message for an agent on a peer, taken once by its `requestId` (docs/peers.md#a-message-to-a-peer).
 *
 * A peer that keeps the ids itself gets the request as it came, a repeat too, also after this hub gave up on the
 * first. For an older peer the hub keeps count: it forwards the message once, answers a repeat itself, and when the
 * answer never came it says so and does not forward again, since the peer could not tell the second from a new one.
 */

/** The code of the answer for a message that may have reached the peer: asking again tells nothing more. */
export const UNSURE = "unsure";

/** What a tunnel or a proxy in between answers, whatever the peer did with the request. */
const LINK_STATUS = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);

/** How long an older peer may take to begin its answer; the phone may have left long before. */
const ANSWER_MS = 60_000;

const unsure = (peer: string) => json({ ok: false, error: `peer ${peer} did not answer, and may have the message`, code: UNSURE }, 502);
const agentKey = (p: Record<string, string>) => `${p.peer}:${p.app}/${p.agent}`;

/** A kind of request that is taken once: what its ids are kept under, what an answer says was done, and that answer again. */
type Kind = {
  key: (p: Record<string, string>) => string;
  takenBy: (res: Response, p: Record<string, string>) => Taken | null | Promise<Taken | null>;
  again: (taken: Taken, p: Record<string, string>) => Response;
};

/** A chat turn, or a message for a running one (`id`). */
const message: Kind = {
  key: agentKey,
  takenBy: (res, p) => {
    const runId = res.ok ? p.id ?? res.headers.get("x-run-id") : null;
    return runId ? { runId, conversation: res.headers.get("x-conversation-id") } : null;
  },
  again: ({ runId, conversation }, p) =>
    p.id
      ? json({ ok: true })
      : // The run's name and nothing of it: whoever asks reads it from the peer, as after any dropped stream.
        new Response(": taken\n\n", { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-run-id": runId, ...(conversation ? { "x-conversation-id": conversation } : {}) } }),
};

/** The Develop session a first message in a project begins in. The hub knows no more of it than its id, which is what the message names. */
export const newSession: Kind = {
  key: (p) => `${p.peer}:${SESSIONS}`,
  takenBy: sessionMade,
  again: ({ session }) => json({ ok: true, session: { id: session } }, 201),
};

/** Forward a chat turn or a message for a running one, or another `kind` of request. `keepsIds`: the peer's snapshot says it keeps the ids itself. */
export function takenOnce(sent: SentMessages, keepsIds: (peer: string) => boolean, forward: PeerHandler, kind = message): PeerHandler {
  return async (req, server) => {
    const peer = req.params.peer ?? "";
    const bytes = await req.arrayBuffer();
    const request = (signal: AbortSignal) => Object.assign(new Request(req.url, { method: req.method, headers: req.headers, body: bytes, signal }), { params: req.params });
    const body = await bodyFields(new Response(bytes));
    const { requestId: _, ...asks } = body ?? {};
    let id;
    try {
      id = body ? requestIdIn(body) : undefined;
    } catch (e) {
      return error(400, (e as Error).message);
    }
    const agent = kind.key(req.params);
    // The hub's own count goes first: a peer updated since does not know what it took before.
    if (id === undefined || (keepsIds(peer) && !(await sent.of(agent, id)))) return forward(request(req.signal), server);

    const take = async (): Promise<Response> => {
      // Not the phone's signal: it may be gone, and what the peer says is still worth knowing.
      const ctrl = new AbortController();
      const late = setTimeout(() => ctrl.abort(new Error("no answer in time")), ANSWER_MS);
      try {
        const res = (await forward(request(ctrl.signal), server)) ?? unsure(peer);
        return LINK_STATUS.has(res.status) ? unsure(peer) : res;
      } finally {
        clearTimeout(late);
      }
    };
    const takenBy = (res: Response) => (res.status === 502 ? { runId: "", conversation: null } : kind.takenBy(res, req.params));
    const again = (taken: Taken) => (taken.runId || taken.session ? kind.again(taken, req.params) : unsure(peer));
    const res = await sent.once({ agent, id, asks: [req.params.id ?? null, asks] }, take, takenBy, again);
    // Nobody reads the stream of a phone that left.
    if (req.signal.aborted) void res.body?.cancel().catch(() => {});
    return res;
  };
}

/**
 * The peer's runs, with the run that has the message `sent` names (docs/panel.md#background-runs): the hub's own word
 * where it has one (none at all for a message whose fate it cannot know), else the peer's; an older peer gives none.
 */
export function takenRun(sent: SentMessages, forward: PeerHandler): PeerHandler {
  return async (req, server) => {
    const id = new URL(req.url).searchParams.get("sent");
    const taken = id ? await sent.of(agentKey(req.params), id) : null;
    const res = await forward(req, server);
    if (!taken || !res?.ok) return res;
    const { sent: _, ...body } = fieldsOrNull(await res.json().catch(() => null)) ?? {};
    return json(!taken.runId ? body : { ...body, sent: { ...taken, conversation: taken.conversation?.slice(`${req.params.peer}/`.length) ?? null } });
  };
}
