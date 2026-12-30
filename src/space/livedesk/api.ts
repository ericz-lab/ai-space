import type { Server, ServerWebSocket } from "bun";
import { error, json } from "../http.ts";
import { sameOrigin } from "../auth/caller.ts";
import type { ModelService } from "../model/service.ts";
import { spaceCall } from "../model/space-call.ts";
import { costOf, type Price, pricedAnswer } from "../prices/price.ts";
import { wantsWebSocket } from "../terminal/api.ts";
import type { WsAttachment, WsData } from "../terminal/service.ts";
import type { LivedeskConfig } from "./config.ts";
import { DELEGATE_SYSTEM } from "./prompt.ts";
import { type Clock, CLOSE_CODES, type LiveHost, LiveSession, type SessionRow } from "./session.ts";
import type { TraceSink } from "./trace.ts";
import type { OperatorRow } from "./operator.ts";
import type { LivedeskStatus, OperatorModel, RealtimeAdapter, ServerMessage, Tool } from "./types.ts";

/**
 * Live Desk's routes (docs/livedesk.md#shape) and the one session they allow at a time.
 *
 *   GET /api/livedesk/status   types.ts `LivedeskStatus`: on, the model, what is missing (no realtime model, no desktop helper, permissions)
 *   WS  /api/livedesk/live     the session's socket (types.ts ClientMessage / ServerMessage)
 *
 * The socket is local only (docs/livedesk.md#interrupts-and-safety): a person's client or panel on this very
 * machine (hosts.ts `localViewer`, as the desktop's `here` and the local-open rule test it) from the panel's
 * own origin (`sameOrigin`, as every browser socket of the Server is checked). The screen it acts on is the
 * one it is shown on; nobody reaches it through a tunnel, the router or a peer.
 */

/** The ledger's app and tag of a session row, and the tag of a task `delegate` hands over (under the app `space`). */
const LIVEDESK_APP = "livedesk";
const LIVEDESK_TAG = "live";
/** An Operator run's row (docs/livedesk.md#the-operator). */
const OPERATOR_TAG = "operator";
export const LIVEDESK_DELEGATE_TAG = "livedesk-delegate";
/** A delegated task gives up after this long; the conversation never waited for it. */
const DELEGATE_TIMEOUT_MS = 15 * 60_000;
/** How long the host's probe answer stands for the status (on macOS a probe may build the helper). */
const PROBE_TTL_MS = 60_000;

type Handler = (req: Request & { params: Record<string, string> }, server: Server<WsData>) => Response | undefined | Promise<Response | undefined>;

/** A socket's handler that can be let go when the upgrade did not happen. */
export type LiveAttachment = WsAttachment & { abandon(): void };

/** `provider`: told `modelFailed` when the model failed a session (the gateway rests it). */
export type RealtimeChoice = { adapter: RealtimeAdapter; model: string; provider?: string; /** Which voice (docs/livedesk.md#cascade); absent in the dry run. */ voice?: "realtime" | "cascade" } | { error: string };

/**
 * The Operator (docs/livedesk.md#the-operator): its model and a maker of one per run; `off` with the reason
 * the session runs in single-model mode (none configured, or switched off); `error` when one is configured
 * but cannot be used (a session is then refused: the person asked for it).
 */
export type OperatorChoice = { model: string; make: () => OperatorModel } | { off: string } | { error: string };

export type LivedeskServiceOptions = {
  config: LivedeskConfig;
  /** Read again for every status and every session: the gateway's models change while the Server runs. */
  resolveModel: () => RealtimeChoice;
  openHost: () => Promise<LiveHost>;
  /** The tools of one session (tools/index.ts `buildTools`): the voice model's, and the Operator's in operator mode. */
  tools: (operator: boolean) => { voice: Tool[]; operator: Tool[] };
  /** Read again for every status and every session, as the realtime model is. Absent: single-model mode. */
  resolveOperator?: () => OperatorChoice;
  /** What the host lacks for a session, in words (the desktop helper's probe); empty = nothing. */
  probe?: () => Promise<string[]>;
  /** One ledger row per session (`ledgerRow`). */
  record?: (row: SessionRow) => void;
  /** The model failed a session: credit, quota, rate or a dropped link (gateway `realtimeFailed`). */
  modelFailed?: (provider: string, message: string) => void;
  clock?: Clock;
  log?: (line: string) => void;
  /** A session's trace file (`SPACE_LIVEDESK_TRACE`, trace.ts `traceFiles`); none = the trace stays in memory. */
  trace?: (id: string) => TraceSink | undefined;
};

export class LivedeskService {
  private current: LiveSession | undefined;
  /** Taken at the upgrade, before the client's `start`: two clients racing get one session. */
  private taken = false;
  private seq = 0;
  private probed: { at: number; missing: string[] } | undefined;
  private readonly log: (line: string) => void;

  constructor(private readonly opts: LivedeskServiceOptions) {
    this.log = opts.log ?? ((l) => console.log(`[livedesk] ${l}`));
  }

  get enabled(): boolean {
    return this.opts.config.enabled;
  }

  get busy(): boolean {
    return this.taken;
  }

  async status(): Promise<LivedeskStatus> {
    const c = this.opts.config;
    const missing: string[] = [];
    if (!c.enabled) missing.push("Live Desk is off (SPACE_LIVEDESK=1 turns it on)");
    const model = this.opts.resolveModel();
    if ("error" in model) missing.push(model.error);
    const op = this.operatorChoice();
    if ("error" in op) missing.push(op.error);
    if (c.enabled) missing.push(...(await this.hostMissing()));
    const operator = "make" in op ? { on: true, model: op.model } : { on: false, ...("off" in op ? { note: op.off } : {}) };
    return { ok: true, on: c.enabled, ...("model" in model ? { model: model.model, ...(model.voice ? { voice: model.voice } : {}) } : {}), operator, viewOnly: c.viewOnly, active: this.taken, idleMs: c.idleMs, maxMs: c.maxMs, missing };
  }

  private operatorChoice(): OperatorChoice {
    if (this.opts.config.viewOnly) return { off: "view only: nothing acts on the screen" };
    return this.opts.resolveOperator?.() ?? { off: "no Operator: the voice model acts on the screen itself (single-model mode)" };
  }

  private async hostMissing(): Promise<string[]> {
    if (!this.opts.probe) return [];
    const now = Date.now();
    if (this.probed && now - this.probed.at < PROBE_TTL_MS) return this.probed.missing;
    try {
      const missing = await this.opts.probe();
      this.probed = { at: now, missing };
      return missing;
    } catch (e) {
      return [`the desktop helper could not be probed: ${(e as Error).message}`];
    }
  }

  /**
   * The socket's handler: a session when one may open, else a refusal (the `error` event and the close),
   * so the client reads the code a browser cannot read from a refused upgrade.
   */
  attachment(): LiveAttachment {
    const c = this.opts.config;
    if (!c.enabled) return refusal("unavailable", "Live Desk is off on this machine (SPACE_LIVEDESK)");
    if (this.taken) return refusal("busy", "a Live Desk session is already open on this machine");
    const model = this.opts.resolveModel();
    if ("error" in model) return refusal("no_model", model.error);
    const op = this.operatorChoice();
    if ("error" in op) return refusal("no_model", op.error);
    const tools = this.opts.tools("make" in op);
    this.taken = true;
    const id = `ld${Date.now().toString(36)}${(++this.seq).toString(36)}`;
    let ws: ServerWebSocket<WsData> | undefined;
    const trace = this.opts.trace?.(id);
    const session = new LiveSession({
      id,
      socket: {
        send: (m) => {
          if (ws?.readyState === 1) ws.send(m);
        },
        close: (code, reason) => {
          if (ws?.readyState === 1) ws.close(code, reason);
        },
      },
      model: model.model,
      adapter: model.adapter,
      openHost: this.opts.openHost,
      tools: tools.voice,
      ...("make" in op ? { operator: { tools: tools.operator, model: op.make } } : {}),
      config: c,
      ...(trace ? { trace } : {}),
      ...(this.opts.clock ? { clock: this.opts.clock } : {}),
      ...(this.opts.record ? { record: this.opts.record } : {}),
      log: (l) => this.log(`${id}: ${l}`),
      onEnd: (row) => {
        if (row.modelError && model.provider) this.opts.modelFailed?.(model.provider, row.modelError);
        if (this.current === session) this.current = undefined;
        this.taken = false;
        this.log(`${id}: ended (${row.reason}) after ${Math.round(row.durationMs / 1000)} s`);
      },
    });
    this.current = session;
    return {
      open: (s) => {
        ws = s;
      },
      message: (_s, m) => {
        if (typeof m === "string") session.handleText(m);
        else session.handleBinary(new Uint8Array(m.buffer, m.byteOffset, m.byteLength));
      },
      close: () => session.clientClosed(),
      abandon: () => session.end("upgrade failed", true),
    };
  }

  /** The Server stops: the open session ends with both sides closed and its row written. */
  stop(): void {
    this.current?.end("server stopping", true);
  }
}

/** A socket that only says why it is refused, then closes. */
function refusal(code: Extract<ServerMessage, { type: "error" }>["code"], message: string): LiveAttachment {
  return {
    open: (ws) => {
      ws.send(JSON.stringify({ type: "error", code, message } satisfies ServerMessage));
      ws.send(JSON.stringify({ type: "closed", reason: message } satisfies ServerMessage));
      ws.close(CLOSE_CODES[code] ?? 4503, message.slice(0, 120));
    },
    message: () => {},
    close: () => {},
    abandon: () => {},
  };
}

export type LivedeskApiOptions = {
  service: LivedeskService;
  /** A person's client or panel on this machine (hosts.ts `localViewer` with auth.ts `personsClient`). */
  localViewer: (req: Request, server: unknown) => boolean;
};

export function createLivedeskRoutes(opts: LivedeskApiOptions): Record<string, Partial<Record<"GET", Handler>>> {
  const { service } = opts;
  return {
    "/api/livedesk/status": {
      GET: async () => json(await service.status()),
    },
    "/api/livedesk/live": {
      GET: (req, server) => {
        if (!sameOrigin(req)) return error(403, "cross-origin request refused");
        if (!wantsWebSocket(req)) return error(426, "websocket required");
        // Local only, told on the socket itself so the client can say why.
        const attachment = opts.localViewer(req, server) ? service.attachment() : refusal("local_only", "Live Desk acts on this machine's screen: only a client or panel on this machine may open it");
        if (server.upgrade(req, { data: { attachment } })) return undefined;
        attachment.abandon();
        return error(400, "websocket upgrade failed");
      },
    },
  };
}

/**
 * The session's ledger row through the model ledger (docs/model.md), as the scheduler's agent runs write
 * theirs: app `livedesk`, tag `live`, the model that answered, its tokens, the microphone's seconds, the
 * characters typed, and the cost at the gateway's price when it has one.
 */
export function ledgerRow(model: Pick<ModelService, "recordExternal">, priceOf?: (served: string) => Price | undefined | null): (row: SessionRow) => void {
  return (row) => {
    const usage = row.usage ? { inputTokens: row.usage.inputTokens, outputTokens: row.usage.outputTokens, cacheReadTokens: row.usage.cacheReadTokens ?? 0, cacheWriteTokens: 0 } : undefined;
    const answer = pricedAnswer(row.model, usage, { audioSeconds: Math.round(row.audioSeconds) });
    const price = priceOf?.(row.model);
    const costUsd = price ? costOf(price, answer) : undefined;
    model.recordExternal({
      app: LIVEDESK_APP,
      tag: LIVEDESK_TAG,
      model: row.model,
      backend: "gateway",
      // The Server's own call, not a scheduled task's.
      origin: "run",
      ok: row.ok,
      ...(row.ok ? {} : { error: row.reason }),
      startedAt: row.startedAt,
      durationMs: row.durationMs,
      promptChars: row.typedChars,
      ...(usage ? { usage } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      // The gateway's priced form (docs/model-gateway.md#prices): a price that changes later costs the row again.
      priceBasis: [answer],
    });
  };
}

/** One Operator run's row through the model ledger: app `livedesk`, tag `operator`, the gateway's tokens and cost for all its requests. */
export function operatorLedgerRow(model: Pick<ModelService, "recordExternal">): (row: OperatorRow) => void {
  return (row) => {
    model.recordExternal({
      app: LIVEDESK_APP,
      tag: OPERATOR_TAG,
      model: row.model,
      backend: "gateway",
      origin: "run",
      ok: row.ok,
      ...(row.error ? { error: row.error } : {}),
      startedAt: row.startedAt,
      durationMs: row.durationMs,
      promptChars: row.promptChars,
      outputChars: row.outputChars,
      ...(row.usage ? { usage: row.usage } : {}),
      ...(row.costUsd !== undefined ? { costUsd: row.costUsd } : {}),
      ...(row.priceBasis ? { priceBasis: row.priceBasis } : {}),
    });
  };
}

/**
 * `delegate` (docs/livedesk.md#tools): one task on the Space's default runtime in full mode, its final text
 * the answer, through the model service (one ledger row under `livedesk-delegate`, the Space's daily budget).
 */
export function delegateThrough(model: Pick<ModelService, "run" | "overBudget" | "recordRefused">, pickModel: () => string): (task: string, signal: AbortSignal) => Promise<string> {
  return async (task, signal) => {
    const a = await spaceCall(model, { prompt: task, system: DELEGATE_SYSTEM, model: pickModel(), mode: "full", tag: LIVEDESK_DELEGATE_TAG, tools: [], timeoutMs: DELEGATE_TIMEOUT_MS, maxTokens: 4000 }, { signal, budget: true });
    if (!a.ok) throw new Error(a.error);
    return a.text;
  };
}
