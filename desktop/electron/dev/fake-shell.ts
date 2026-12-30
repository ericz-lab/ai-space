/**
 * What the new shell reads that the old panel does not (docs/unified-shell.md), for a fake Space with
 * `shell`: the conversations, the dashboards and the rail, the interface document. Without `shell` the
 * fake is an older Server: `/next`, `/classic` and these routes answer 404.
 */
import type { ConversationView } from "../../../src/space/conversations/types.ts";
import { DEFAULT_INTERFACE } from "../../../src/space/interface/types.ts";
import type { ReadinessAnswer } from "../../../src/space/model/readiness.ts";
import { FRAME_PATH, type FrameState, frameMessage } from "../../../src/space/packages/frame-protocol.ts";

const talk = (id: string, agent: string, title: string, state: ConversationView["state"], minutes: number, more: Partial<ConversationView> = {}): ConversationView => ({
  id,
  machine: null,
  source: "chat",
  agent,
  sid: id,
  ref: null,
  app: agent.split("/")[0]!,
  title,
  state,
  runId: null,
  unread: false,
  pinned: false,
  archived: false,
  parentId: null,
  createdAt: Date.now() - (minutes + 30) * 60_000,
  lastActiveAt: Date.now() - minutes * 60_000,
  ...more,
});

export const TALKS: ConversationView[] = [
  talk("sess-r1", "notes/writer", "Tidy up last week's meeting notes", "working", 2),
  talk("sess-plan", "ai-todo/planner", "Plan the week around the talk", "needs-you", 14, { unread: true }),
  talk("sess-rent", "ledger/bookkeeper", "Rent and utilities in October", "done", 180),
];

/** The pages a Space with the shell serves besides `/`. */
export const SHELL_PAGES: ReadonlySet<string> = new Set(["/next", "/classic"]);

/** A route only a Space with the shell has: its answer with `shell`, 404 without; null for any other route. */
export function shellRoute(req: Request, path: string, on: boolean): Response | null {
  const own = SHELL_PAGES.has(path) || /^\/api\/(?:conversations|dashboards|interface|components)(?:\/|$)/.test(path);
  if (!on) return own ? Response.json({ ok: false, error: "not found" }, { status: 404 }) : null;
  if (path.endsWith("/watch")) return null;
  if (path === "/api/conversations") return Response.json({ ok: true, conversations: TALKS, machines: [] });
  // What a person changes of one (seen, pinned, its title): answered, not kept.
  const one = /^\/api\/conversations\/([^/]+)$/.exec(path);
  if (one && req.method === "PATCH") return Response.json({ ok: true, conversation: TALKS.find((t) => t.id === decodeURIComponent(one[1]!)) ?? TALKS[0] });
  if (path === "/api/dashboards" && req.method === "GET") return Response.json({ ok: true, dashboards: [], rail: ["app:notes", "app:ledger"] });
  if (path === "/api/interface" && req.method === "GET") return Response.json({ ok: true, interface: DEFAULT_INTERFACE, rail: ["app:notes", "app:ledger"], rev: 0, changes: [] });
  if (path === "/api/permissions/resolve") return Response.json({ ok: true, resolved: { level: "ask" } });
  if (path === "/api/model/readiness") return Response.json({ ok: true, name: "Studio", machines: [{ machine: "", state: "ready", canSend: true, clis: [], refused: [] }] } satisfies ReadinessAnswer);
  if (path === "/api/components") return Response.json({ ok: true, components: [] });
  return null;
}

/** A package's page as the gateway gives it to a frame of the shell: it says its session was kept. */
export const framed = (html: string, state: FrameState = "ready") => html.replace("</body>", `<script>parent.postMessage(${JSON.stringify(frameMessage(state))}, "*")</script></body>`);
export const isFrameRenewal = (u: URL) => u.searchParams.get("path") === FRAME_PATH;
