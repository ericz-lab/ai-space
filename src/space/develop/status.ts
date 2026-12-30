import type { RunInfo, RunListener } from "../agents/runs.ts";
import { NO_RUNTIME } from "../agents/turn.ts";
import { fieldsOrNull } from "../decode.ts";
import { classifyFailure } from "../model/failure.ts";
import { SPACE_APP } from "../space-app.ts";
import { type TurnWords, endWords, needsWords, nextUntold, requestIds } from "../notify/turn.ts";
import { clip } from "../text.ts";
import { type Price, costOf, costOfSum, pricedAnswer } from "../prices/price.ts";
import type { Totals } from "../runtimes/claude-figures.ts";
import type { Usage } from "../runtimes/types.ts";
import { type DevelopHooks, type RunsPort, type TurnDir, sessionState, titleFrom } from "./service.ts";
import { type DevelopStatusStore, type DevelopStore, EMPTY_USAGE, NOTIFY_SETTINGS, type NotifySetting, type SessionNotice, type SessionUsage } from "./store.ts";
import type { TurnLog } from "./turn-log.ts";
import { type LimitReport, type TurnReport, tokensOf, turnReport, turnShare } from "./usage.ts";

/**
 * Usage and status of the Develop page's sessions (docs/develop.md#usage-and-status), beside the
 * service: it follows each Developer run the service tells it about and
 *
 * - writes one ledger row per Developer turn (app `space`, tag `develop.turn`) with the tokens and
 *   cost its runtime reported, else the cost at the model's list price, else none;
 * - keeps each session's running totals, its status (`working`, `needs-you`, `done`, `failed`,
 *   `idle`) and why it cannot go on (the Space's budget refused its turn, a limit stopped it) on the
 *   session's row, and tells the page's watch streams;
 * - remembers the limit windows the runtimes reported, for the sidebar's meter;
 * - sends a notification when a session needs the person (and, set so, when a turn ends) while the
 *   session is not open in a page someone is looking at; one that was open and is left without an
 *   answer is told of a little later;
 * - asks a basic-tier model for a title once the first turn ended.
 *
 * The Space's budget is asked before a Developer turn starts (`gate`); a turn that runs is never cut
 * off by it. Nothing here touches another agent's turns.
 */

export const DEVELOP_TURN_TAG = "develop.turn";
export const DEVELOP_TITLE_TAG = "develop.title";
/** The usage ledger's tag of a drafted commit message (handin.ts). */
export const DEVELOP_COMMIT_TAG = "develop.commit";

/** One ledger row (model/store.ts `add`), as this writes it. */
export type TurnRow = {
  app: typeof SPACE_APP;
  tag: string;
  model: string;
  runtime: string;
  backend: string;
  origin: "run";
  status: "ok" | "error";
  error?: string;
  startedAt: number;
  durationMs: number;
  promptChars: number;
  outputChars?: number;
  usage?: Usage;
  costUsd?: number;
};

/** What the page's watch stream tells (`GET /api/develop/watch`). */
export type StatusNews = { type: "session"; id: number } | { type: "summary"; summary: StatusSummary };
export type StatusSummary = { needsYou: number; working: number; failed: number; done: number };

/** A limit window as the sidebar's meter shows it; `rest` is the model service's rest of the runtime. */
export type LimitView = { runtime: string; window: string; status: LimitReport["status"]; utilization: number | null; resetsAt: string | null; at: string; kind?: string };

export type DevelopNotification = TurnWords & { url: string; key: string; session: number };

export type DevelopStatusOptions = {
  store: DevelopStore;
  status: DevelopStatusStore;
  runs: RunsPort & { subscribe(id: string, after: number, listener: RunListener): (() => void) | null; openRequests(id: string): string[] };
  /** Write a ledger row; absent: no row (tests of the status alone). */
  ledger?: (row: TurnRow) => void;
  /** The Space's budget: the refusal while it is used up (model/budgets.ts `check("space")`). */
  budget?: () => { message: string; resetsAt: number } | undefined;
  /** A model's list price for a runtime (the prices module); undefined when unknown. */
  price?: (runtime: string, model: string) => Price | undefined;
  /** The model service's rest of a runtime on this machine (model/health.ts `resting`). */
  rest?: (runtime: string) => { until: string; kind?: string } | undefined;
  notify?: (n: DevelopNotification) => Promise<void>;
  /** The notice with this key was answered, or the person went on: it asks for nothing any more. */
  settled?: (key: string) => void;
  /** A short title for a first message from a basic-tier model; undefined when it could not (refused, failed, timed out). */
  title?: (message: string) => Promise<string | undefined>;
  /** Whether the session is open in the shell, as a conversation (conversations/open.ts). */
  shown?: (session: number) => boolean;
  /** Told when a page of the shell stopped showing something (conversations/open.ts `onLeave`). */
  onLeave?: (fn: () => void) => () => void;
  /** How long a session left without an answer waits before it is told of. */
  unansweredMs?: number;
  /** The panel's address for the notification's link (`https://panel.example`); "" for a relative link. */
  panelBase?: string;
  now?: () => number;
  log?: (line: string) => void;
  /** Each session's turns with their figures, for the transcript's past turns (turn-log.ts); absent: not kept. */
  turns?: TurnLog;
};

/** As ordinary conversations have it (conversations/notices.ts): a reload or a page that connects again is no leaving. */
const UNANSWERED_MS = 20_000;

/** A session that waits for the person: the requests they were told of (absent: none yet), and the time it has left since it was last looked at. */
type Need = { told?: Set<string>; timer?: ReturnType<typeof setTimeout> };

const needsKey = (id: number) => `develop:${id}:needs`;

const LIMITS_KEY = "limits";
const NOTIFY_KEY = "notify";
/** A window heard of longer ago than this, with no reset time, is forgotten. */
const LIMIT_KEPT_MS = 24 * 3600_000;

const KINDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

/**
 * The cost of a turn: the runtime's own figure for it, else its tokens at the model's list price, else
 * unknown. A long-context price is one request's, so each request the runtime told of is priced by
 * itself, and the tokens known only as a sum at the base rate.
 */
export function turnCost(report: Pick<TurnReport, "usage" | "requests"> & { costUsd?: number }, model: string | undefined, price: Price | undefined): number | undefined {
  if (report.costUsd !== undefined) return report.costUsd;
  if (!report.usage || !model || !price) return undefined;
  let rest = report.usage;
  let cost = 0;
  for (const r of report.requests ?? []) {
    const left = { ...rest };
    for (const k of KINDS) left[k] -= r[k];
    const one = costOf(price, pricedAnswer(model, r));
    // Requests that are more than the turn's own sum are not its: the sum alone counts.
    if (one === undefined || KINDS.some((k) => left[k] < 0)) return costOfSum(price, pricedAnswer(model, report.usage));
    rest = left;
    cost += one;
  }
  const sum = costOfSum(price, pricedAnswer(model, rest));
  return sum === undefined ? undefined : cost + sum;
}

/** A session's totals with one more turn. */
export function addTurn(before: SessionUsage | null, t: { usage?: Usage; costUsd?: number; /** The cost is worked out at list prices. */ estimated?: boolean; model?: string; contextTokens?: number; contextWindow?: number; durationMs: number }): SessionUsage {
  const b = before ?? EMPTY_USAGE;
  const u = t.usage;
  return {
    inputTokens: b.inputTokens + (u?.inputTokens ?? 0),
    outputTokens: b.outputTokens + (u?.outputTokens ?? 0),
    cacheReadTokens: b.cacheReadTokens + (u?.cacheReadTokens ?? 0),
    cacheWriteTokens: b.cacheWriteTokens + (u?.cacheWriteTokens ?? 0),
    costUsd: t.costUsd === undefined ? b.costUsd : (b.costUsd ?? 0) + t.costUsd,
    unpriced: b.unpriced + (t.costUsd === undefined ? 1 : 0),
    estimated: (b.estimated ?? 0) + (t.costUsd !== undefined && t.estimated ? 1 : 0),
    turns: b.turns + 1,
    contextTokens: t.contextTokens ?? b.contextTokens,
    contextWindow: t.contextWindow ?? b.contextWindow,
    model: t.model ?? b.model,
    lastTurn: { tokens: tokensOf(u), costUsd: t.costUsd ?? null, durationMs: t.durationMs, model: t.model ?? null },
  };
}

/** A model's answer as a title: its first line, without quotes or a trailing period, at most 80 characters. */
export function cleanTitle(raw: string): string {
  const line = raw.trim().split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  return clip(line.replace(/^(title|标题)\s*[:：]\s*/i, "").replace(/^["'“”‘’「」《》`*]+|["'“”‘’「」《》`*]+$/g, "").replace(/[.。]$/, "").trim(), 80);
}

export class DevelopStatus implements DevelopHooks {
  private readonly following = new Map<string, () => void>();
  private readonly watchers = new Set<(news: StatusNews) => void>();
  /** The sessions open in a page someone looks at now, one entry per watch stream. */
  private readonly open = new Map<symbol, number | null>();
  /** Each session that waits for the person now. */
  private readonly needs = new Map<number, Need>();
  private readonly offLeave: () => void;
  private limitsSeen = new Map<string, LimitReport & { runtime: string; at: number }>();
  /** Each conversation's running totals at its last result line, for the turn that resumes it (usage.ts `turnShare`); a session's are on its row too. */
  private readonly totals = new Map<string, Totals>();

  constructor(private readonly opts: DevelopStatusOptions) {
    this.limitsSeen = this.readLimits();
    this.offLeave = opts.onLeave?.(() => this.left()) ?? (() => {});
    // The status column after a restart: the runs that were running ended with the process.
    for (const s of opts.store.sessions()) this.refresh(s.id, false);
  }

  private now() {
    return (this.opts.now ?? Date.now)();
  }
  private log(line: string) {
    (this.opts.log ?? ((l) => console.log(`[develop] ${l}`)))(line);
  }

  // ------------------------------------------------------------------ hooks the service calls

  gate(id: number): Extract<TurnDir, { ok: false }> | undefined {
    const refused = this.opts.budget?.();
    if (!refused) return undefined;
    this.opts.status.setNotice(id, { kind: "budget", message: refused.message, resetsAt: refused.resetsAt, at: this.now() });
    this.emit(id);
    return { ok: false, status: 429, error: refused.message };
  }

  started(id: number, run: Pick<RunInfo, "id">): void {
    this.opts.status.setNotice(id, null);
    this.follow(run.id, id);
    this.refresh(id);
  }

  runNews(run: RunInfo, session: number | null): void {
    if (run.status === "running") {
      if (session !== null) {
        this.follow(run.id, session);
        this.refresh(session);
      }
      return;
    }
    this.ended(run, session);
  }

  changed(id: number, patch: { title?: string }): void {
    if (patch.title !== undefined) this.opts.status.setTitleBy(id, "person");
    this.refresh(id);
  }

  viewOf(id: number): { usage: SessionUsage | null; notice: (Omit<SessionNotice, "resetsAt" | "at"> & { resetsAt: string | null; at: string }) | null } {
    const r = this.opts.status.of(id);
    const n = r?.notice;
    return { usage: r?.usage ?? null, notice: n ? { kind: n.kind, message: n.message, resetsAt: n.resetsAt === null ? null : new Date(n.resetsAt).toISOString(), at: new Date(n.at).toISOString() } : null };
  }

  // ------------------------------------------------------------------ the page

  /** Follow the changes: each session that changed, then the summary. Returns the function that stops it. */
  watch(listener: (news: StatusNews) => void, openSession: number | null = null): () => void {
    const key = Symbol("watch");
    this.open.set(key, openSession);
    this.watchers.add(listener);
    return () => {
      this.watchers.delete(listener);
      if (this.open.delete(key) && openSession !== null) this.left();
    };
  }

  summary(): StatusSummary {
    const c = this.opts.status.counts();
    return { needsYou: c["needs-you"] ?? 0, working: c.working ?? 0, failed: c.failed ?? 0, done: c.done ?? 0 };
  }

  /** The limit windows known: what the runtimes reported, and the model service's rests of the runtimes the sessions use. */
  limits(runtimes: string[]): LimitView[] {
    const now = this.now();
    const out: LimitView[] = [];
    for (const l of this.limitsSeen.values()) {
      if (l.resetsAt !== null ? l.resetsAt <= now : now - l.at > LIMIT_KEPT_MS) continue;
      out.push({ runtime: l.runtime, window: l.window, status: l.status, utilization: l.utilization, resetsAt: l.resetsAt === null ? null : new Date(l.resetsAt).toISOString(), at: new Date(l.at).toISOString() });
    }
    for (const runtime of new Set(runtimes)) {
      const rest = this.opts.rest?.(runtime);
      if (rest && Date.parse(rest.until) > now) out.push({ runtime, window: "rest", status: "rejected", utilization: null, resetsAt: rest.until, at: new Date(now).toISOString(), ...(rest.kind ? { kind: rest.kind } : {}) });
    }
    return out.sort((a, b) => a.runtime.localeCompare(b.runtime) || a.window.localeCompare(b.window));
  }

  /** Sessions whose title holds every word, newest first. */
  byTitle(words: string[], limit: number): number[] {
    return this.opts.status.byTitle(words, limit);
  }

  notifySetting(): NotifySetting {
    const v = this.opts.status.setting(NOTIFY_KEY);
    return (NOTIFY_SETTINGS as readonly string[]).includes(v ?? "") ? (v as NotifySetting) : "needs-you";
  }

  setNotifySetting(v: NotifySetting): void {
    this.opts.status.setSetting(NOTIFY_KEY, v);
  }

  close(): void {
    this.offLeave();
    for (const id of [...this.needs.keys()]) this.answered(id);
    for (const stop of this.following.values()) stop();
    this.following.clear();
    this.watchers.clear();
  }

  // ------------------------------------------------------------------ internals

  private emit(id: number): void {
    const news: StatusNews[] = [{ type: "session", id }, { type: "summary", summary: this.summary() }];
    for (const w of this.watchers) {
      for (const n of news) {
        try {
          w(n);
        } catch (e) {
          this.log(`watcher failed: ${(e as Error).message}`);
        }
      }
    }
  }

  private isOpen(id: number): boolean {
    for (const v of this.open.values()) if (v === id) return true;
    return this.opts.shown?.(id) ?? false;
  }

  /** Follow a running run's events: an approval asked or answered changes the session's status. */
  private follow(runId: string, session: number): void {
    if (this.following.has(runId)) return;
    const stop = this.opts.runs.subscribe(runId, 0, {
      onEvent: (ev) => {
        if (/^\s*\{\s*"type"\s*:\s*"approval_(request|resolved)"/.test(ev.line)) this.refresh(session);
      },
      onEnd: () => this.following.delete(runId),
    });
    if (stop && this.opts.runs.get(runId)?.status === "running") this.following.set(runId, stop);
  }

  /** Compute the session's status from its runs, keep it on the row, tell the page; a session that starts to wait for the person is notified. */
  private refresh(id: number, tell = true): void {
    const s = this.opts.store.session(id);
    if (!s) return;
    const run = s.runId ? this.opts.runs.get(s.runId) : null;
    const waiting = !!run && run.status === "running" && this.opts.runs.waiting().some((r) => r.id === run.id);
    const state = sessionState(s.state, s.unread, run, waiting);
    const changed = this.opts.status.setStatus(id, state);
    if (state !== "needs-you") {
      this.answered(id);
      // One that failed with its question unanswered stays for the person to see; so does what a restart ended (`tell` false).
      if (changed && tell && state !== "failed") this.opts.settled?.(needsKey(id));
    }
    else if (changed) {
      this.answered(id);
      this.needs.set(id, {});
      this.notifyNeeds(id);
    } else this.anotherWaits(id);
    if (tell) this.emit(id);
  }

  private ended(run: RunInfo, session: number | null): void {
    this.following.get(run.id)?.();
    this.following.delete(run.id);
    // A question before a turn (`RunRegistry.ask`): nothing ran, so there is nothing to count or to tell of.
    if (run.runtime === NO_RUNTIME) return void (session !== null && this.refresh(session));
    const lines: string[] = [];
    this.opts.runs.subscribe(run.id, 0, { onEvent: (ev) => lines.push(ev.line), onEnd: () => {} })?.();
    const report = turnReport(lines);
    const model = report.model ?? run.model ?? undefined;
    const conversation = run.sid ?? run.sessionId;
    const share = turnShare(report, conversation ? (this.totals.get(conversation) ?? (session !== null ? this.opts.status.totals(session) : undefined)) : undefined);
    if (share.usage) report.usage = share.usage;
    if (conversation) this.keepTotals(conversation, session, report.results.length ? share.after : null);
    const estimated = share.costUsd === undefined;
    const cost = turnCost({ ...report, ...(estimated ? {} : { costUsd: share.costUsd }) }, model, model ? this.opts.price?.(run.runtime, model) : undefined);
    const durationMs = Math.max(0, (run.finishedAt ?? this.now()) - run.startedAt);
    // The ledger has every Developer turn, a session's or a fork's (docs/model.md#develop-turns).
    try {
      this.opts.ledger?.({
        app: SPACE_APP, tag: DEVELOP_TURN_TAG, model: model ?? run.runtime, runtime: run.runtime, backend: `agent:${run.runtime}`, origin: "run",
        status: run.status === "done" ? "ok" : "error", ...(run.status !== "done" ? { error: run.error ?? run.status } : {}),
        startedAt: run.startedAt, durationMs, promptChars: run.message.length,
        ...(report.outputChars !== undefined ? { outputChars: report.outputChars } : {}), ...(report.usage ? { usage: report.usage } : {}), ...(cost !== undefined ? { costUsd: cost } : {}),
      });
    } catch (e) {
      this.log(`run ${run.id}: ledger row not written: ${(e as Error).message}`);
    }
    this.keepLimits(run.runtime, report.limits);
    if (session === null) return;
    const s = this.opts.store.session(session);
    if (!s) return;
    // The turn with its figures, for its footer when the transcript is read back (docs/develop.md#transcript).
    try {
      this.opts.turns?.add({ runId: run.id, sessionId: session, startedAt: run.startedAt, endedAt: run.startedAt + durationMs, status: run.status, ...(model ? { model } : {}), ...(report.usage ? { usage: report.usage } : {}), ...(cost !== undefined ? { costUsd: cost, ...(estimated ? { estimated } : {}) } : {}), ...(report.runtimeTurn ? { runtimeTurn: report.runtimeTurn } : {}) });
    } catch (e) {
      this.log(`run ${run.id}: its turn was not kept: ${(e as Error).message}`);
    }
    const st = this.opts.status.of(session);
    this.opts.status.setUsage(session, addTurn(st?.usage ?? null, { ...(report.usage ? { usage: report.usage } : {}), ...(cost !== undefined ? { costUsd: cost, estimated } : {}), ...(model ? { model } : {}), ...(report.contextTokens !== undefined ? { contextTokens: report.contextTokens } : {}), ...(report.contextWindow !== undefined ? { contextWindow: report.contextWindow } : {}), durationMs }));
    // A turn a limit refused or cut off says so, with the reset time when the runtime named one.
    const limitNotice = this.limitNotice(run, report);
    if (limitNotice) this.opts.status.setNotice(session, limitNotice);
    this.refresh(session);
    if (s.runId === run.id && run.status !== "stopped") this.notifyEnded(session, s.title, run, limitNotice);
    if (st?.titleBy === "auto" && run.trigger === "user" && run.message.trim()) void this.writeTitle(session, run.message);
  }

  /** The conversation's totals for its next turn; null: a turn ended without saying them (its process was killed), so what is known no longer holds. */
  private keepTotals(conversation: string, session: number | null, after: Totals | null | undefined): void {
    if (after === undefined) return;
    this.totals.delete(conversation);
    if (after) this.totals.set(conversation, after);
    if (this.totals.size > 500) this.totals.delete(this.totals.keys().next().value!);
    if (session !== null) this.opts.status.setTotals(session, after);
  }

  /** The runtime's own CLI goes on with the session's conversation: what it spends is no turn's here. */
  cliUsed(id: number): void {
    const sid = this.opts.store.session(id)?.sid;
    if (sid) this.keepTotals(sid, id, null);
  }

  private limitNotice(run: RunInfo, report: TurnReport): SessionNotice | null {
    if (run.status === "done" || run.status === "stopped") return null;
    const hit = report.limits.find((l) => l.status === "rejected");
    const f = run.error ? classifyFailure(run.error, this.now()) : { kind: "other" as const };
    if (!hit && f.kind !== "rate" && f.kind !== "quota" && f.kind !== "credit") return null;
    return { kind: "limit", message: clip(run.error?.replace(/\|\d{9,13}$/, "").trim() || `the ${hit?.window ?? ""} limit is reached`, 500), resetsAt: hit?.resetsAt ?? f.resetsAt ?? null, at: this.now() };
  }

  private keepLimits(runtime: string, reports: LimitReport[]): void {
    if (!reports.length) return;
    const at = this.now();
    for (const l of reports) this.limitsSeen.set(`${runtime}\n${l.window}`, { ...l, runtime, at });
    this.opts.status.setSetting(LIMITS_KEY, JSON.stringify([...this.limitsSeen.values()]));
  }

  private readLimits(): Map<string, LimitReport & { runtime: string; at: number }> {
    const out = new Map<string, LimitReport & { runtime: string; at: number }>();
    try {
      const raw: unknown = JSON.parse(this.opts.status.setting(LIMITS_KEY) ?? "[]");
      for (const v of Array.isArray(raw) ? raw : []) {
        const r = fieldsOrNull(v);
        if (!r) continue;
        if (typeof r.runtime !== "string" || typeof r.window !== "string" || typeof r.at !== "number") continue;
        const status = r.status === "rejected" || r.status === "warning" ? r.status : "allowed";
        out.set(`${r.runtime}\n${r.window}`, { runtime: r.runtime, window: r.window, status, utilization: typeof r.utilization === "number" ? r.utilization : null, resetsAt: typeof r.resetsAt === "number" ? r.resetsAt : null, at: r.at });
      }
    } catch {
      /* none kept */
    }
    return out;
  }

  private url(id: number): string {
    return `${this.opts.panelBase ?? ""}/#develop=${id}`;
  }

  private send(n: DevelopNotification): void {
    if (!this.opts.notify) return;
    this.opts.notify(n).catch((e: Error) => this.log(`session ${n.session}: notification not sent: ${e.message}`));
  }

  /** Tell of a session that waits, unless someone looks at it: then once it was left (`left`). Once for each wait, but for what is left when they answered what they were told of (`nextUntold`). */
  private notifyNeeds(id: number): void {
    const need = this.needs.get(id);
    const s = this.opts.store.session(id);
    if (!need || !s?.runId || !this.toTell(id, need) || this.notifySetting() === "off" || this.isOpen(id)) return;
    const [first] = requestIds(this.opts.runs.openRequests(s.runId));
    need.told = new Set([...(need.told ?? []), ...(first === undefined ? [] : [first])]);
    this.send({ ...needsWords(s.title || `Develop session #${id}`, this.opts.runs.openRequests(s.runId), "The Developer asks you something."), url: this.url(id), key: needsKey(id), session: id });
  }

  private toTell(id: number, need: Need): boolean {
    if (!need.told) return true;
    const runId = this.opts.store.session(id)?.runId;
    return !!runId && nextUntold(need.told, requestIds(this.opts.runs.openRequests(runId)), (r) => r) !== undefined;
  }

  /** One of several requests was answered: after a moment, in which they may answer the rest too, the person is told of the next. */
  private anotherWaits(id: number): void {
    const need = this.needs.get(id);
    if (need?.told && !need.timer && this.toTell(id, need)) this.tellLater(id, need);
  }

  /** A page stopped showing something: what waits and was not told of has its time from now, and is told of unless a page shows it then. */
  private left(): void {
    for (const [id, need] of this.needs) if (!need.timer && this.toTell(id, need)) this.tellLater(id, need);
  }

  private tellLater(id: number, need: Need): void {
    need.timer = setTimeout(() => {
      need.timer = undefined;
      this.notifyNeeds(id);
    }, this.opts.unansweredMs ?? UNANSWERED_MS);
    need.timer.unref?.();
  }

  private answered(id: number): void {
    clearTimeout(this.needs.get(id)?.timer);
    this.needs.delete(id);
  }

  /** A turn that ended in front of the person asks nothing more of them: unlike a wait, it is not told of when they leave. */
  private notifyEnded(id: number, title: string, run: RunInfo, limit: SessionNotice | null): void {
    if (this.notifySetting() !== "all" || this.isOpen(id)) return;
    this.send({ ...endWords(title || `Develop session #${id}`, run, "The Developer's turn ended.", limit !== null), url: this.url(id), key: `develop:${id}:end`, session: id });
  }

  /** The first turn ended: a model's title, unless the person named the session meanwhile; the first line stays when it cannot. */
  private async writeTitle(id: number, message: string): Promise<void> {
    this.opts.status.setTitleBy(id, "kept");
    if (!this.opts.title) return;
    let title: string | undefined;
    try {
      title = await this.opts.title(message);
    } catch {
      title = undefined;
    }
    const clean = title ? cleanTitle(title) : "";
    if (!clean || clean === titleFrom(message)) return;
    if (this.opts.status.writeModelTitle(id, clean)) this.emit(id);
  }
}
