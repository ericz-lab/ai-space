import { DEVELOPER_AGENT, DEVELOPER_NAME } from "../agents/builtin.ts";
import { RunStateError } from "../agents/runs.ts";
import type { ApprovalScope } from "../runtimes/types.ts";
import { type PendingRequest, type ReplyPort, type ReplyTarget, pendingOf } from "../notify/reply.ts";
import type { DevelopService, RunsPort } from "./service.ts";
import { SPACE_APP } from "../space-app.ts";

type ChatHandler = (req: Request & { params: Record<string, string> }) => Response | Promise<Response>;

/** The chat route's permission mode for a session's permission (docs/develop.md#the-agent). */
const MODE: Record<string, string | undefined> = { ask: undefined, edit: "acceptEdits", plan: "plan", full: "bypassPermissions" };

/**
 * A Develop session as a notification's reply target (docs/notify.md#replying-from-the-inbox,
 * docs/develop.md#usage-and-status): a reply from the inbox is a message in the session, added to
 * its running turn or starting the next one through the Developer's chat route with the session's
 * id, model, permission and effort, as the page sends it; an approval or question its turn waits on
 * is answered from the thread.
 */
export function developReplyPort(opts: { chat: ChatHandler; runs: RunsPort & { openRequests(id: string): string[]; steer(id: string, input: { message: string }): Promise<void>; respond(id: string, request: string, decision: "allow" | "deny", answers?: Record<string, string[]>, scope?: ApprovalScope): boolean }; service: Pick<DevelopService, "session" | "view"> }): ReplyPort {
  const { chat, runs, service } = opts;
  const idOf = (target: ReplyTarget) => {
    if (target.kind !== "develop") throw new Error("not a Develop session");
    return target.session;
  };
  const find = (id: number) => {
    try {
      return service.session(id);
    } catch {
      return undefined;
    }
  };
  const running = (id: number) => {
    const s = find(id);
    const run = s?.runId ? runs.get(s.runId) : null;
    return run?.status === "running" ? run : undefined;
  };
  const waiting = (id: number): PendingRequest[] => {
    const run = running(id);
    return run ? runs.openRequests(run.id).flatMap((line) => pendingOf(run.id, line) ?? []) : [];
  };
  return {
    async view(target) {
      const s = find(idOf(target));
      if (!s) return undefined;
      const v = await service.view(s);
      return { title: s.title || `Develop session #${s.id}`, state: v.state, url: `/#develop=${s.id}`, waiting: waiting(s.id) };
    },
    async reply(target, text) {
      const id = idOf(target);
      const s = find(id);
      if (!s) throw Object.assign(new Error("this Develop session is gone"), { status: 404 });
      const run = running(id);
      if (run) {
        try {
          await runs.steer(run.id, { message: text });
          return { text: "added to the running turn", how: "steer" };
        } catch (e) {
          if (!(e instanceof RunStateError) || runs.get(run.id)?.status === "running") throw e;
        }
      }
      const mode = MODE[s.permission];
      const body = { develop: id, message: text, interactive: true, ...(s.model ? { model: s.model } : {}), ...(mode ? { permissionMode: mode } : {}), ...(s.effort ? { effort: s.effort } : {}) };
      const req = Object.assign(new Request(`http://space.local/api/agents/${DEVELOPER_AGENT}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: { app: SPACE_APP, agent: DEVELOPER_NAME } });
      const res = await chat(req);
      if (!res.ok || !res.headers.get("x-run-id")) {
        const raw = await res.text().catch(() => "");
        let message = raw;
        try {
          const parsed: unknown = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && "error" in parsed && typeof parsed.error === "string") message = parsed.error;
        } catch {
          /* plain text */
        }
        throw Object.assign(new Error(message.slice(0, 300) || `HTTP ${res.status}`), { status: res.status });
      }
      await res.body?.cancel().catch(() => {});
      return { text: "a new turn started", how: "turn", url: `/#develop=${id}` };
    },
    async answer(target, run, request, decision, answers, scope) {
      const id = idOf(target);
      if (!waiting(id).some((p) => p.run === run && p.id === request && (!scope || p.scopes?.includes(scope)))) return false;
      return scope ? runs.respond(run, request, decision, answers, scope) : runs.respond(run, request, decision, answers);
    },
    // develop/fix-ui: "Allow for this session" from the thread, when the request offers it.
    scoped: true,
  };
}
