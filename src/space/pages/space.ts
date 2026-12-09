/**
 * The Space's agent routes, called with this app's own token (ai-space docs/app-spec.md, `agents`;
 * docs/panel.md, "Apps and their agents"): list the agents, read an agent's recent sessions, start a
 * chat turn (a background run streamed as server-sent events), attach to a run again, stop it.
 * The Space picks the runtime and keeps the run going when nobody listens. This app never starts a
 * model CLI itself.
 *
 * An app's token reaches its own agents, and every app's agents only when the operator lists the
 * app in SPACE_AGENT_CALLERS; Space Assistant's conversations stay the owner's. A refused lookup is
 * just "not found here".
 */

export type AgentRef = { app: string; agent: string };
export type ChatStart = { message: string; sessionId?: string; permissionMode?: string };
/** A started (or re-attached) run: its id and its event stream, `data:` lines with their `id:` sequence. */
export type RunStream = { runId: string; events: AsyncIterable<{ seq: number | null; data: string }> };

export class SpaceError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type Space = {
  agents(): Promise<{ id: string; app: string; name: string; peer?: string }[]>;
  sessions(a: AgentRef): Promise<{ sid: string; title: string; ts: number }[]>;
  chat(a: AgentRef, body: ChatStart): Promise<RunStream>;
  attach(a: AgentRef, runId: string, after: number): Promise<RunStream>;
  stop(a: AgentRef, runId: string): Promise<void>;
};

export function parseAgentId(id: string): AgentRef | null {
  const m = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)$/.exec(id);
  return m ? { app: m[1]!, agent: m[2]! } : null;
}

/** Server-sent events, one `{ seq, data }` per `data:` line, as they arrive. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncIterable<{ seq: number | null; data: string }> {
  const reader = body.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>).getReader();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let at: number;
      while ((at = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        let seq: number | null = null;
        for (const row of block.split("\n")) {
          if (row.startsWith("id:")) {
            const n = Number(row.slice(3).trim());
            if (Number.isFinite(n)) seq = n;
          } else if (row.startsWith("data:")) yield { seq, data: row.slice(5).trim() };
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function spaceClient(apiUrl: string, token: string, fetcher: typeof fetch = fetch): Space {
  const base = (a: AgentRef) => `${apiUrl}/api/agents/${a.app}/${a.agent}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const call = async (url: string, init?: RequestInit): Promise<Response> => {
    let res: Response;
    try {
      // A turn can think for longer than Bun's default fetch timeout before its first byte.
      res = await fetcher(url, { ...init, headers, ...({ timeout: false } as object) });
    } catch (e) {
      throw new SpaceError(0, `the Space is not answering: ${(e as Error).message}`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let msg = text;
      try {
        msg = (JSON.parse(text) as { error?: string }).error ?? text;
      } catch {
        // plain text
      }
      throw new SpaceError(res.status, msg.slice(0, 300) || `HTTP ${res.status}`);
    }
    return res;
  };
  const stream = (res: Response, runId: string): RunStream => {
    if (!res.body) throw new SpaceError(502, "the Space sent no event stream");
    return { runId, events: sseEvents(res.body) };
  };
  return {
    async agents() {
      const r = (await (await call(`${apiUrl}/api/agents?icons=manifest`)).json()) as { agents?: { id: string; app: string; name: string; peer?: string }[] };
      return r.agents ?? [];
    },
    async sessions(a) {
      const r = (await (await call(`${base(a)}/sessions`)).json()) as { sessions?: { sid: string; title: string; ts: number }[] };
      return r.sessions ?? [];
    },
    async chat(a, body) {
      const res = await call(`${base(a)}/chat`, { method: "POST", body: JSON.stringify(body) });
      const runId = res.headers.get("x-run-id");
      if (!runId) throw new SpaceError(502, "the Space did not name the run");
      return stream(res, runId);
    },
    async attach(a, runId, after) {
      return stream(await call(`${base(a)}/runs/${encodeURIComponent(runId)}/events?after=${after}`), runId);
    },
    async stop(a, runId) {
      await call(`${base(a)}/runs/${encodeURIComponent(runId)}/stop`, { method: "POST", body: "{}" });
    },
  };
}

/**
 * Which agent owns a conversation: the agent named in the origin when there is one, else the local
 * agent whose recent sessions list it. Agents this app may not read are skipped; peers' agents run
 * elsewhere and are never asked.
 */
export async function findOwner(space: Space, sessions: string[], hint?: string): Promise<{ agent: AgentRef; session: string } | null> {
  if (!sessions.length) return null;
  const hinted = hint ? parseAgentId(hint) : null;
  const candidates: AgentRef[] = hinted ? [hinted] : [];
  if (!hinted) {
    for (const a of await space.agents()) if (!a.peer && a.id === `${a.app}/${a.name}`) candidates.push({ app: a.app, agent: a.name });
  }
  for (const agent of candidates) {
    let list: { sid: string }[];
    try {
      list = await space.sessions(agent);
    } catch (e) {
      if (e instanceof SpaceError && e.status !== 0) continue;
      throw e;
    }
    const hit = sessions.find((s) => list.some((x) => x.sid === s));
    if (hit) return { agent, session: hit };
  }
  // The agent the origin names may have dropped the session from its recent list; it can still be resumed.
  if (hinted) return { agent: hinted, session: sessions[0]! };
  return null;
}
