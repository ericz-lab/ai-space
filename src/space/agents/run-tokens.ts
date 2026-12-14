import { DIRECTOR_AGENT } from "./builtin.ts";
import type { RunRegistry } from "./runs.ts";

/** Agents whose turns get a run token and may delegate. */
export const DELEGATORS = [DIRECTOR_AGENT] as const;

/** Who a run token belongs to: the run of an agent that may delegate, or a delegate's run (`delegation`). */
export type RunCaller = { agent: string; runId: string; delegation?: number };

/** What every run token starts with: a token of that shape whose turn ended is told apart from a stranger's. */
const RUN_TOKEN_PREFIX = "srt_";

/**
 * The run tokens (docs/orders.md#who-may-call): a random secret per turn of a delegating agent,
 * minted before the turn starts and bound to its run once the run exists; it stops working when
 * the run ends. Kept in memory only: a restart ends every run.
 */
export class RunTokens {
  private readonly byToken = new Map<string, { agent: string; runId: string | null; delegation?: number }>();

  constructor(private readonly runs: RunRegistry) {}

  /**
   * A token for a turn of `agent`: a delegator's, or, for the turn a delegation starts
   * (`delegation`), a delegate's that only the worktree routes take. Undefined for any other turn.
   */
  mint(agent: string, opts: { delegation?: number } = {}): { token: string; bind: (runId: string) => void; drop: () => void } | undefined {
    const delegator = (DELEGATORS as readonly string[]).includes(agent);
    if (!delegator && opts.delegation === undefined) return undefined;
    const token = `${RUN_TOKEN_PREFIX}${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex")}`;
    const entry = { agent, runId: null as string | null, ...(!delegator && opts.delegation !== undefined ? { delegation: opts.delegation } : {}) };
    this.byToken.set(token, entry);
    return {
      token,
      bind: (runId) => {
        entry.runId = runId;
        this.runs.subscribe(runId, Number.MAX_SAFE_INTEGER, { onEvent() {}, onEnd: () => this.byToken.delete(token) });
      },
      drop: () => this.byToken.delete(token),
    };
  }

  /** The run a token belongs to while that run runs; undefined for anything else. */
  resolve(token: string): RunCaller | undefined {
    const e = this.byToken.get(token);
    if (!e?.runId) return undefined;
    if (this.runs.get(e.runId)?.status !== "running") {
      this.byToken.delete(token);
      return undefined;
    }
    return { agent: e.agent, runId: e.runId, ...(e.delegation !== undefined ? { delegation: e.delegation } : {}) };
  }

  /**
   * The run a token belongs to while that run runs; `stale` for a run token whose turn ended (or that
   * this process never minted: a restart ends every run), so a route can say why it refuses; undefined
   * for anything else (an app's token, the operator's).
   */
  callerOf(token: string): RunCaller | "stale" | undefined {
    return this.resolve(token) ?? (token.startsWith(RUN_TOKEN_PREFIX) ? "stale" : undefined);
  }

  /** Whether the string is a run token at all (for the host guard). */
  known(token: string): boolean {
    return this.byToken.has(token);
  }
}
