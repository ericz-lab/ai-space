import type { Level } from "../permissions/types.ts";
import type { RunRegistry } from "./runs.ts";

/**
 * Who a run token belongs to: the running turn of a conversation, with the permission level it runs
 * at, and the delegation that started it when one did (`delegation`).
 */
export type RunCaller = { agent: string; runId: string; level: Level; delegation?: number };

/** What every run token starts with: a token of that shape whose turn ended is told apart from a stranger's. */
const RUN_TOKEN_PREFIX = "srt_";
/** Conversations whose token is remembered; past it the one longest without a turn goes (its next turn gets a new one). */
const MAX_CONVERSATIONS = 500;

const LEVEL_OF_MODE = new Map<string, Level>([["plan", "plan"], ["acceptEdits", "edit"], ["bypassPermissions", "full"]]);
/** The level a turn runs at, from the permission mode it was started with; none is `ask`. */
export const levelOfMode = (mode: string | undefined): Level => LEVEL_OF_MODE.get(mode ?? "") ?? "ask";

/** The mode a turn of a level is started with; none for `ask`. */
export const modeOfLevel = (level: Level): string | undefined => [...LEVEL_OF_MODE].find(([, l]) => l === level)?.[0];

/** One conversation's token and the turn it stands for now (the last one, once that ended). */
type Conversation = { token: string; agent: string; sessions: Set<string>; turn: Omit<RunCaller, "agent"> | null; /** Made for a process opened before the turn (`warm`); no turn has it yet. */ warm?: true };

/** A turn's token: `bind` once its run exists, `session` whenever the runtime names the conversation, `drop` when the turn did not start. */
export type MintedToken = { token: string; bind: (runId: string) => void; session: (sid: string) => void; drop: () => void };

/**
 * The run tokens (docs/orders.md#who-may-call): a random secret per conversation, the same for each
 * of its turns, because a live runtime process goes on only while its environment does
 * (runtimes/live.ts `liveFingerprint`): a new secret per turn would restart it, and end its
 * background jobs, at every message. It works only while a turn of that conversation runs, one the
 * runtime started by itself included. Kept in memory only: a restart ends every run and every process.
 */
export class RunTokens {
  private readonly byToken = new Map<string, Conversation>();
  private readonly bySession = new Map<string, Conversation>();

  constructor(private readonly runs: RunRegistry) {
    // A turn the runtime starts by itself (a background job reported) goes on with the last turn's rights.
    runs.watch((news) => {
      if (news.type !== "run" || news.run.trigger !== "background" || news.run.status !== "running" || !news.run.sessionId) return;
      const c = this.bySession.get(keyOf(news.run.agent, news.run.sessionId));
      if (c?.turn) c.turn = { ...c.turn, runId: news.run.id };
    });
  }

  /**
   * The token of a process opened before its turn (docs/runtimes.md#a-process-before-the-turn), which carries it in its
   * environment: the conversation's (`session`), or the one `agent`'s next new conversation gets. It opens nothing until
   * that turn runs, and stands for that turn's level alone.
   */
  warm(agent: string, session?: string): MintedToken {
    const none = () => {};
    return { token: this.kept(agent, session).token, bind: none, session: none, drop: none };
  }

  private kept(agent: string, session?: string): Conversation {
    const known = session ? this.bySession.get(keyOf(agent, session)) : this.spare(agent);
    if (known) return known;
    const c: Conversation = { token: newToken(), agent, sessions: new Set(session ? [session] : []), turn: null, warm: true };
    this.byToken.set(c.token, c);
    if (session) this.bySession.set(keyOf(agent, session), c);
    this.evict();
    return c;
  }

  /** The token made for `agent`'s next new conversation. */
  private spare(agent: string): Conversation | undefined {
    for (const c of this.byToken.values()) if (c.warm && c.agent === agent && !c.sessions.size) return c;
    return undefined;
  }

  /**
   * The token for a turn of `agent`: its conversation's (`session`, left out for a new one and for a
   * fork), or a new one. Nothing about the conversation changes until `bind`, so a turn that is
   * refused leaves the running one's rights as they are.
   */
  mint(agent: string, turn: { session?: string; delegation?: number; level: Level }): MintedToken {
    const known = turn.session ? this.bySession.get(keyOf(agent, turn.session)) : turn.delegation === undefined ? this.spare(agent) : undefined;
    const c: Conversation = known ?? { token: newToken(), agent, sessions: new Set(), turn: null };
    delete c.warm;
    // Last in the map: the newest used.
    this.byToken.delete(c.token);
    this.byToken.set(c.token, c);
    if (!known) this.evict();
    const session = (sid: string) => {
      c.sessions.add(sid);
      this.bySession.set(keyOf(agent, sid), c);
    };
    return {
      token: c.token,
      bind: (runId) => {
        c.turn = { runId, level: turn.level, ...(turn.delegation !== undefined ? { delegation: turn.delegation } : {}) };
        if (turn.session) session(turn.session);
      },
      session,
      drop: () => {
        if (!c.turn) this.forget(c);
      },
    };
  }

  /** The turn a token stands for while it runs; undefined for anything else. */
  resolve(token: string): RunCaller | undefined {
    const c = this.byToken.get(token);
    return c?.turn && this.running(c) ? { agent: c.agent, ...c.turn } : undefined;
  }

  /**
   * The turn a token stands for while it runs; `stale` for a run token whose turn ended (or that this
   * process never minted: a restart ends every run), so a route can say why it refuses; undefined for
   * anything else (an app's token, the operator's).
   */
  callerOf(token: string): RunCaller | "stale" | undefined {
    return this.resolve(token) ?? (token.startsWith(RUN_TOKEN_PREFIX) ? "stale" : undefined);
  }

  /** Whether the string is the token of a running turn (for the host guard). */
  known(token: string): boolean {
    return this.resolve(token) !== undefined;
  }

  private running(c: Conversation): boolean {
    return !!c.turn && this.runs.get(c.turn.runId)?.status === "running";
  }

  private forget(c: Conversation): void {
    this.byToken.delete(c.token);
    for (const sid of c.sessions) if (this.bySession.get(keyOf(c.agent, sid)) === c) this.bySession.delete(keyOf(c.agent, sid));
  }

  private evict(): void {
    for (const c of this.byToken.values()) {
      if (this.byToken.size <= MAX_CONVERSATIONS) return;
      // One without a turn yet is being started, unless it is only kept ready.
      if (c.turn ? !this.running(c) : c.warm) this.forget(c);
    }
  }
}

const newToken = () => `${RUN_TOKEN_PREFIX}${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex")}`;
const keyOf = (agent: string, session: string) => `${agent}\n${session}`;
