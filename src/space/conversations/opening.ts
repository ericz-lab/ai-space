import { isOwner, markOwner } from "../auth/caller.ts";
import { type RouteRequest, error } from "../http.ts";
import type { ConversationService } from "./service.ts";

/** The routes a conversation's transcript is read by: an agent's here, an agent's on a peer, a Develop session's own lines. */
export type TranscriptReads = Record<"chat" | "peer" | "develop", (req: RouteRequest, server: any) => Response | undefined | Promise<Response | undefined>>;

/**
 * A conversation by its id alone, for a page that opens on it: the page's address names only the id, so
 * its transcript would have to wait for the page's script and then for the list, which has the session. The
 * answer holds each route's own answer under the address the page asks for it at (shell/talk-live.ts).
 * `seen` is the conversation as the list had it before the transcript was read: one that the list says the
 * same of is no older than the list.
 */
export async function openingResponse(service: Pick<ConversationService, "list">, reads: TranscriptReads, req: RouteRequest, server: unknown): Promise<Response> {
  const view = service.list({ archived: true }).conversations.find((c) => c.id === req.params.id);
  if (!view || view.group) return error(404, "no such conversation");
  const seen = { runId: view.runId, state: view.state, lastActiveAt: view.lastActiveAt };
  const [app = "", agent = ""] = view.agent.split("/");
  // The handlers ask the server for the caller's address by the request it knows.
  const asked = { requestIP: () => (server as Bun.Server<unknown> | undefined)?.requestIP(req) ?? null };
  const read = async (by: keyof TranscriptReads, path: string, params: Record<string, string>): Promise<string | null> => {
    const own = Object.assign(new Request(new URL(path, req.url), { headers: req.headers, signal: req.signal }), { params });
    if (isOwner(req)) markOwner(own);
    const res = await reads[by](own, asked);
    return res?.status === 200 ? res.text() : (await res?.body?.cancel(), null);
  };
  // The part the page asks for is asked of each, and is in the address it knows the answer by.
  const part = new URL(req.url).search;
  const got: string[] = [];
  const keep = (path: string, answer: string) => void got.push(`{"path":${JSON.stringify(path)},"answer":${answer}}`);
  if (view.source === "develop" && view.ref !== null && !view.machine) {
    const path = `/api/develop/sessions/${view.ref}/transcript${part}`;
    const answer = await read("develop", path, { id: String(view.ref) });
    if (answer) keep(path, answer);
    // Claude Code's own lines are the whole of it; another runtime's are read from its agent.
    if (!answer || !/^\{"ok":true,"events":null/.test(answer)) return whole(seen, got);
  }
  if (view.sid) {
    const path = `/agents/${encodeURIComponent(app)}/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(view.sid)}${part}`;
    const at = view.machine ? `/api/peers/${encodeURIComponent(view.machine)}${path}` : `/api${path}`;
    const answer = await read(view.machine ? "peer" : "chat", at, { app, agent, sid: view.sid, ...(view.machine ? { peer: view.machine } : {}) });
    if (answer) keep(at, answer);
  }
  return whole(seen, got);
}

/** The answers go in as they came: a long transcript is not read and written again only to be passed on. */
const whole = (seen: unknown, reads: string[]) => new Response(`{"ok":true,"seen":${JSON.stringify(seen)},"reads":[${reads.join(",")}]}`, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
