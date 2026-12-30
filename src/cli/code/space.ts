import { DEVELOPER_AGENT } from "../../space/agents/builtin.ts";
import { type Decoded, array, boolean, lenient, nullable, number, object, oneOf, optional, string } from "../../space/decode.ts";
import type { ConversationState } from "../../space/conversations/types.ts";
import { LEVELS, type Level, narrower } from "../../space/permissions/types.ts";
import { GATEWAY_RUNTIME } from "../../space/runtimes/gateway-models.ts";
import type { Client } from "../client.ts";
import { ApiError } from "../types.ts";
import { beforeRun, some, transcript, turnsOf } from "./history.ts";
import { Conversation, type Offer, type Opened, type Run, runList, sessionRow } from "./session.ts";
import type { CodeSession, CodeSpace, Place, Resumable } from "./types.ts";
import { type Line, TIMING, type Timing, developerRoute, read, routeOf, said } from "./wire.ts";

/**
 * What the terminal chat asks of the Space outside a conversation: its machines, projects and conversations, and one
 * of them opened (`session.ts`). Of a peer only what the hub forwards is asked for (docs/develop.md#from-another-machine).
 */

const project = object({ id: number, name: string, path: string, missing: boolean, lastUsedAt: optional(nullable(string)) });
const projectList = object({ projects: array(project) });
const directory = object({ path: string });
const level = object({ resolved: object({ level: oneOf(LEVELS) }) });
const STATES = ["working", "needs-you", "failed", "done", "idle"] as const satisfies readonly ConversationState[];
const conversation = object({ id: string, machine: nullable(string), source: string, agent: string, sid: nullable(string), ref: nullable(number), title: string, state: oneOf(STATES), runId: nullable(string), lastActiveAt: number });
const conversationList = object({ conversations: some(conversation), machines: some(object({ name: string, online: boolean })) });
const sessionList = object({ sessions: some(object({ id: number, cwd: string })) });
const chatList = object({ sessions: some(object({ sid: string, runtime: nullable(string), model: optional(nullable(string)) })) });
const agentList = object({
  agents: some(
    object({
      app: string,
      name: string,
      peer: optional(string),
      defaultModel: optional(string),
      standIn: optional(string),
      modelOptions: optional(array(object({ value: string, runtime: string, model: string, unavailable: lenient(oneOf(["signed-out", "offline"])) }))),
      gateway: optional(object({ models: array(object({ value: string, model: string, unavailable: optional(string) })) })),
    }),
  ),
});

/** The turns read back when a conversation is gone on with: what a person scrolls back over. */
const HISTORY_TURNS = 20;
/** The runs that ended this short ago are heard of again when the conversation opens. */
const RECENT_S = 60;
/** A turn may end or begin while the transcript is read; it is read again then, this often. */
const READS = 3;

export function createCodeSpace(client: Client, deps: { timing?: Partial<Timing> } = {}): CodeSpace {
  const timing = { ...TIMING, ...deps.timing };
  const line: Line = { client, timing };

  const projects = async (machine: string | null) => (await read(line, routeOf(machine, "/develop/projects"), projectList)).projects;
  /** The directory's real path on its machine, which is what a project and a session are known by. */
  const real = async (machine: string | null, path: string) => (await read(line, routeOf(machine, `/develop/dirs?path=${encodeURIComponent(path)}`), directory)).path;

  /** The project that is this very directory; one around it is another place to work. */
  async function projectAt(machine: string | null, path: string): Promise<Decoded<typeof project>> {
    const at = await real(machine, path);
    const known = async () => (await projects(machine)).find((p) => p.path === at);
    const found = await known();
    if (found) return found;
    try {
      return object({ project })(await client.post<unknown>(routeOf(machine, "/develop/projects"), { path: at }), "POST /api/develop/projects").project;
    } catch (e) {
      // Another window added it meanwhile.
      const now = e instanceof ApiError && e.status === 409 ? await known() : undefined;
      if (now) return now;
      throw said(e);
    }
  }

  /** What the machine offers the Developer. A peer does not list its own: its Engineer has the same models (`useAgent` in src/web/shell/talk-live.ts). */
  async function offerOf(machine: string | null): Promise<Offer & { standIn: string | null }> {
    const { agents } = await read(line, "/api/agents?develop=1", agentList);
    const row = (name: string) => agents.find((a) => a.app === "space" && a.name === name && (a.peer ?? null) === machine);
    const agent = machine ? (row("engineer") ?? row("assistant")) : row("developer");
    if (!agent) throw new Error(machine ? `${machine} does not say which models it has.` : "The Space does not say which models it has.");
    const gateway = (agent.gateway?.models ?? []).filter((m) => !m.unavailable).map(({ value, model }) => ({ value, runtime: GATEWAY_RUNTIME, model }));
    const models = (agent.modelOptions ?? []).map(({ unavailable, ...m }) => ({ ...m, ...(unavailable ? { unavailable } : {}) }));
    return { models: [...models, ...gateway], defaultModel: agent.defaultModel ?? null, standIn: agent.standIn ?? null };
  }

  /** The level a new conversation of the project begins with; "ask first" where that cannot be read. */
  const levelOf = (machine: string | null, id: number | null): Promise<Level> =>
    read(line, routeOf(machine, `/permissions/resolve?${new URLSearchParams({ agent: DEVELOPER_AGENT, ...(id !== null ? { project: String(id) } : {}) })}`), level).then(
      (d) => d.resolved.level,
      () => "ask",
    );

  const conversations = () => read(line, "/api/conversations", conversationList);
  /** The Developer's, but for those nothing was ever said in: made for a first message that was refused, or opened in the panel and left. */
  const developed = async (): Promise<(Resumable & { runId: string | null })[]> =>
    (await conversations()).conversations
      .flatMap(({ id, machine, source, agent, sid, ref, title, state, runId, lastActiveAt }) => (source === "develop" && agent === DEVELOPER_AGENT && ref !== null && (sid !== null || runId !== null || title) ? [{ id, machine, session: ref, sid, title, state, runId, lastActiveAt }] : []))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt);

  /** What a conversation is on its machine. A peer serves no Develop session: its settings and its directory stay there. */
  type Known = Pick<Opened, "place" | "sid" | "title"> & { from: string | null; runId: string | null; row?: Decoded<typeof sessionRow> };
  async function known(which: Resumable): Promise<Known> {
    if (which.machine === null) {
      const { session: row } = await read(line, routeOf(null, `/develop/sessions/${which.session}`), object({ session: sessionRow }));
      const place: Place = { machine: null, path: row.cwd, project: row.projectName };
      return { place, sid: row.sid, from: row.sid ?? row.forkOf ?? null, title: row.title, runId: row.runId, row };
    }
    // The list may be a while old by now, and a conversation goes on under new ids.
    const now = (await developed()).find((c) => c.id === which.id) ?? { ...which, runId: null };
    return { place: { machine: which.machine, path: "", project: "" }, sid: now.sid, from: now.sid, title: now.title, runId: now.runId };
  }

  /** What was said so far, and the turn that goes on, which is shown from its own events and not twice. */
  async function soFar(machine: string | null, c: Known): Promise<Pick<Opened, "turns" | "run" | "read">> {
    const now = async (): Promise<{ run?: Run; read: string[] }> => {
      const { runs } = await read(line, developerRoute(machine, `/runs?recent=${RECENT_S}`), runList);
      const own = runs.filter((r) => r.id === c.runId || (c.sid !== null && (r.sid === c.sid || r.sessionId === c.sid)));
      const run = own.find((r) => r.status === "running");
      return { ...(run ? { run } : {}), read: own.flatMap((r) => (r === run ? [] : [r.id])) };
    };
    let before = await now();
    for (let n = 1; ; n++) {
      const messages = c.from
        ? await read(line, developerRoute(machine, `/sessions/${encodeURIComponent(c.from)}?turns=${HISTORY_TURNS}`), transcript).then(
            (d) => d.messages,
            (e) => {
              // The runtime keeps no record of it, or has none yet: the conversation goes on all the same.
              if (e instanceof ApiError && e.status === 404) return [];
              throw e;
            },
          )
        : [];
      const after = await now();
      if (after.run?.id === before.run?.id || n === READS) return { turns: turnsOf(after.run ? beforeRun(messages, after.run.message) : messages), ...after };
      before = after;
    }
  }

  return {
    machines: async () => (await conversations()).machines,

    projects: async (machine) => (await projects(machine)).sort((a, b) => (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? "")).map(({ id, name, path, missing }) => ({ id, name, path, missing })),

    async start({ machine, path }, options = {}): Promise<CodeSession> {
      if (!path) throw new Error(`Name a directory${machine ? ` on ${machine}` : ""} to work in.`);
      const { id, name, path: at } = await projectAt(machine, path);
      const [permission, offer] = await Promise.all([options.permission ?? levelOf(machine, id), offerOf(machine).catch(() => null)]);
      return new Conversation({ client, timing }, {
        place: { machine, path: at, project: name },
        settings: { model: options.model ?? offer?.standIn ?? null, permission, effort: options.effort ?? null },
        offer,
        offers: () => offerOf(machine),
        project: id,
        session: null,
        sid: null,
        title: "",
        turns: [],
      });
    },

    async resumable({ machine, path } = {}) {
      // No route the hub forwards tells which directory a peer's conversation works in.
      if (machine && path !== undefined) throw new Error(`${machine} does not say in which directory its conversations work: choose one of all it has.`);
      const all = (await developed()).filter((c) => (path !== undefined || machine === null ? c.machine === null : machine === undefined || c.machine === machine)).map(({ runId: _, ...c }) => c);
      if (path === undefined) return all;
      const [at, { sessions }] = await Promise.all([real(null, path), read(line, "/api/develop/sessions", sessionList)]);
      const here = new Set(sessions.filter((s) => s.cwd === at).map((s) => s.id));
      return all.filter((c) => here.has(c.session));
    },

    async resume(which, options = {}): Promise<CodeSession> {
      const { machine } = which;
      const c = await known(which);
      const [said, offer, ran, permission] = await Promise.all([
        soFar(machine, c),
        offerOf(machine).catch(() => null),
        c.sid ? read(line, developerRoute(machine, "/sessions"), chatList).then((d) => d.sessions.find((s) => s.sid === c.sid), () => undefined) : undefined,
        // A peer does not tell the level the person gave the conversation there. The machine's own may be freer than that
        // (a conversation kept at "ask" on a machine set to "full"), so nothing goes on freer than "ask first" unasked.
        options.permission ?? c.row?.permission ?? levelOf(machine, null).then((l) => narrower("ask", l)),
      ]);
      const session = new Conversation({ client, timing }, {
        place: c.place,
        settings: { model: c.row?.model ?? null, permission, effort: c.row?.effort ?? null },
        offer,
        offers: () => offerOf(machine),
        project: null,
        session: which.session,
        sid: c.sid,
        title: c.title,
        ran: { runtime: ran?.runtime ?? c.row?.runtime ?? null, model: ran?.model ?? null },
        ...(c.row?.usage ? { context: { tokens: c.row.usage.contextTokens ?? undefined, window: c.row.usage.contextWindow ?? undefined } } : {}),
        ...said,
      });
      try {
        await session.set({ model: options.model, permission: options.permission, effort: options.effort });
      } catch (e) {
        session.close();
        throw e;
      }
      return session;
    },
  };
}
