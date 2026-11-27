/**
 * A thing's detail as a thread (thread-*.html): what the person said, what the work took and did,
 * the Director's words, the helpers it handed work to, what waits for the person, and what is being
 * done right now. Built from what the Space gives, never from guesses:
 *
 *   orders            GET /api/orders/topics/:id          the person's words, with time, `via`, the screenshot
 *   delegations       (same answer)                        the helpers: brief, state, result
 *   transcript        GET <director>/sessions/:sid         turns: the order headers (〔Order #N …〕),
 *                                                          the tool calls and the text of each reply
 *   runs              GET <director>/runs                  when each turn started and ended
 *   approvals         the run's event stream               what waits for a yes
 *   live              the running turn's event stream      its tool calls and text so far
 *
 * Tool calls are turned into plain words by one small table (`stepOf`); a call that has no plain
 * words is counted, never shown, and no tool name, path beyond a file's name, or JSON reaches the
 * page. Pure, no I/O; the main process builds the thread and hands only these items to the page.
 */
import { stripStatus } from "./things.ts";
import type { Approval, Delegation, Order, Topic, TranscriptMessage } from "./types.ts";
import { instant } from "./time.ts";

// ------------------------------------------------------------------ tool calls in plain words

export type StepKind = "read" | "edit" | "web-search" | "web-open" | "command" | "app";
/** One line of "做了…": a kind, the file's name / the site / the app's title, and how many in a row. */
export type StepLine = { kind: StepKind; name?: string; n?: number };

/** A tool call as the transcript or the event stream gives it: the tool's name and its main input as text. */
export type ToolCall = { name: string; input: string; failed?: boolean };

const KINDS: [RegExp, "bash" | "read" | "edit" | "web"][] = [
  [/^(bash|pwsh|shell|exec|exec_command|command|command_execution|local_shell|run_command|terminal)$/i, "bash"],
  [/^(read|read_file|read_image|view|notebookread|cat)$/i, "read"],
  [/^(write|write_file|create_file|edit|multiedit|notebookedit|apply_patch|patch|file_change|str_replace)$/i, "edit"],
  [/^(webfetch|websearch|web_fetch|web_search|fetch|browse)$/i, "web"],
];

/** The last part of a path, without the folders; "" when the text is not a plain path. */
export function fileName(path: string): string {
  const first = path.split(/,\s*/)[0]!.trim();
  if (!first || /[\n{}[\]"]/.test(first)) return "";
  const parts = first.replace(/[\\/]+$/, "").split(/[\\/]/);
  const name = parts[parts.length - 1]!.trim();
  return name.length > 60 ? `${name.slice(0, 57)}…` : name;
}

/** A URL's site ("example.com"), without www.; "" when it is not a URL. */
export function siteOf(text: string): string {
  const m = /https?:\/\/[^\s"'<>)]+/i.exec(text);
  if (!m) return "";
  try {
    return new URL(m[0]).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * One tool call in plain words. null: a call that is shown another way (a delegation, which is a
 * helper card); "other": a call that has no plain words, counted as "还有 N 步".
 * `apps` maps an app's id to its title, for a capability call (`/api/call/<app>/<capability>`).
 */
export function stepOf(call: ToolCall, apps: Readonly<Record<string, string>> = {}): StepLine | "other" | null {
  const bare = call.name.replace(/^mcp__.*__/, "");
  const kind = KINDS.find(([re]) => re.test(bare))?.[1];
  const input = call.input ?? "";
  if (kind === "bash") {
    if (/\bspace\s+delegate\b/.test(input)) return null;
    const cap = /\/api\/call\/([\w.@-]+)\/[\w.@-]+/.exec(input);
    if (cap) {
      const title = apps[cap[1]!];
      return title ? { kind: "app", name: title } : "other";
    }
    return { kind: "command" };
  }
  if (kind === "read" || kind === "edit") {
    const name = fileName(input);
    return name ? { kind, name } : "other";
  }
  if (kind === "web") {
    const site = siteOf(input);
    if (/search/i.test(bare) && !site) {
      const q = input.replace(/\s+/g, " ").trim();
      return q && q.length <= 40 && !/[{}[\]"]/.test(q) ? { kind: "web-search", name: q } : { kind: "web-search" };
    }
    return site ? { kind: "web-open", name: site } : { kind: "web-open" };
  }
  return "other";
}

/**
 * The lines of a turn's "做了…": consecutive repeats folded (the same file read twice is one
 * line; three commands in a row are "运行了 3 条命令"), at most `max` lines; the rest and the calls
 * without plain words are `more`.
 */
export function stepLines(calls: readonly ToolCall[], apps: Readonly<Record<string, string>> = {}, max = 8): { steps: StepLine[]; more: number } {
  const steps: StepLine[] = [];
  let more = 0;
  for (const c of calls) {
    const s = stepOf(c, apps);
    if (s === null) continue;
    if (s === "other") {
      more++;
      continue;
    }
    const last = steps[steps.length - 1];
    if (last && last.kind === s.kind && last.name === s.name) {
      if (s.kind === "command") last.n = (last.n ?? 1) + 1;
      continue;
    }
    steps.push({ ...s });
  }
  if (steps.length > max) {
    for (const s of steps.slice(max)) more += s.n ?? 1;
    steps.length = max;
  }
  return { steps, more };
}

/** What a running turn is doing now: its last call in plain words, when it has them. */
export function currentStep(calls: readonly ToolCall[], apps: Readonly<Record<string, string>> = {}): StepLine | null {
  for (let i = calls.length - 1; i >= 0; i--) {
    const s = stepOf(calls[i]!, apps);
    if (s === null) continue;
    return s === "other" ? null : { kind: s.kind, ...(s.name ? { name: s.name } : {}) };
  }
  return null;
}

/** A tool's input as the transcript writes it (the command, the file, the query, the URL), from the event stream's object. */
export function callInput(input: unknown): string {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  const i = input as Record<string, unknown>;
  const v = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.query ?? i.queries ?? i.url;
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.join(" ");
  return "";
}

// ------------------------------------------------------------------ durations

/** "1 分 12 秒" / "1 min 12 s", "48 秒" / "48 s", "1 小时 5 分" / "1 h 5 min". */
export function durationWords(ms: number, lang: "zh" | "en"): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (lang === "zh") {
    if (h) return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
    if (m) return sec ? `${m} 分 ${sec} 秒` : `${m} 分钟`;
    return `${sec} 秒`;
  }
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  if (m) return sec ? `${m} min ${sec} s` : `${m} min`;
  return `${sec} s`;
}

// ------------------------------------------------------------------ the transcript as turns

/** One turn of the Director's session: what started it, its tool calls and its last words. */
export type Turn = {
  /** The orders it took (from the 〔Order #N …〕 headers of its message). */
  orders: number[];
  /** A delegation's result delivered as a new turn (〔Delegation #N · role · state〕). */
  delegation?: number;
  /** Words the person typed straight into the Director's chat (no order header), cleaned. */
  said?: string;
  calls: ToolCall[];
  /** Its last words without the status line; "" while there are none. */
  text: string;
};

const ORDER_HEADER = /〔Order #(\d+)[^〕]*〕/g;
const DELEGATION_HEADER = /^\s*〔Delegation #(\d+) · [a-z][a-z0-9-]* · [a-z]+〕/;

/** A message the person typed into the chat, without the lines the Space or a runtime adds. */
function cleanSaid(text: string): string {
  return text
    .split("\n")
    .filter((l) => !/^\s*[〔<]/.test(l))
    .join("\n")
    .trim();
}

function lastWords(texts: readonly string[]): string {
  for (let i = texts.length - 1; i >= 0; i--) {
    const s = stripStatus(texts[i]!).trim();
    if (s) return s;
  }
  return "";
}

/** The session's messages grouped into turns, each from a message of the person's side to the next. */
export function turnsOf(messages: readonly TranscriptMessage[]): Turn[] {
  const out: Turn[] = [];
  let texts: string[] = [];
  const close = () => {
    const t = out[out.length - 1];
    if (t) t.text = lastWords(texts);
    texts = [];
  };
  for (const m of messages) {
    if (m.role === "user") {
      close();
      const text = typeof m.text === "string" ? m.text : "";
      const orders = [...text.matchAll(ORDER_HEADER)].map((x) => Number(x[1]));
      const d = DELEGATION_HEADER.exec(text);
      if (orders.length) out.push({ orders, calls: [], text: "" });
      else if (d) out.push({ orders: [], delegation: Number(d[1]), calls: [], text: "" });
      else {
        const said = cleanSaid(text);
        out.push({ orders: [], ...(said ? { said } : {}), calls: [], text: "" });
      }
      continue;
    }
    if (!out.length) out.push({ orders: [], calls: [], text: "" });
    const turn = out[out.length - 1]!;
    const steps = Array.isArray(m.steps) ? m.steps : null;
    if (steps) {
      for (const s of steps) {
        if (s.kind === "text" && typeof s.text === "string") texts.push(s.text);
        else if (s.kind === "tool" && typeof s.name === "string") turn.calls.push({ name: s.name, input: typeof s.input === "string" ? s.input : "", failed: s.failed === true });
      }
    } else if (typeof m.text === "string") texts.push(m.text);
  }
  close();
  return out;
}

// ------------------------------------------------------------------ the thread

export type RunTimes = { id: string; startedAt: number; finishedAt: number | null; status: string; message?: string };

/** The running turn as its event stream told it so far. */
export type LiveTurn = { runId: string; calls: ToolCall[]; text: string };

export type HelperState = "running" | "waiting" | "done" | "failed" | "stopped";

export type ThreadItem =
  | { kind: "said"; key: string; at: number; text: string; voice: boolean; orderId?: number; image?: boolean }
  | { kind: "worked"; key: string; at: number; startedAt: number | null; endedAt: number | null; running: boolean; steps: StepLine[]; more: number }
  | { kind: "reply"; key: string; at: number; text: string }
  | { kind: "helper"; key: string; at: number; state: HelperState; title: string; body: string; open: boolean }
  | { kind: "ask"; key: string; at: number; approval: Approval }
  | { kind: "note"; key: string; at: number; note: "not-started" }
  | { kind: "working"; key: string; at: number; since: number; step: StepLine | null; helper?: string; stop: StopTarget | null };

/** What 停下 stops: the Director's running turn, or a helper's work. */
export type StopTarget = { kind: "run"; runId: string } | { kind: "delegation"; id: number };

export type ThreadInput = {
  topic: Topic;
  orders: readonly Order[];
  /** The Director's session; null when it has none yet or the runtime no longer keeps it. */
  messages: readonly TranscriptMessage[] | null;
  /** The Director's runs of this topic's session (any order). */
  runs: readonly RunTimes[];
  delegations: readonly Delegation[];
  approvals: readonly Approval[];
  live: LiveTurn | null;
  /** An imported room's history (the old path), when the topic has one. */
  imported?: readonly { at: string; who: string; text: string }[];
  /** App id → title, for capability calls. */
  apps?: Readonly<Record<string, string>>;
  /** A member's role → its title in the page's language. */
  members?: Readonly<Record<string, string>>;
};

const ENDED: Record<string, HelperState> = { done: "done", error: "failed", timeout: "failed", interrupted: "failed", stopped: "stopped" };

/** A helper's state on the card: running, waiting (on the person), or how it ended. */
export const helperState = (state: string): HelperState => (state === "waiting" ? "waiting" : ENDED[state] ?? "running");

/** The brief's goal in one line: the line after "Goal:", without the folders of a path. */
export function briefGoal(brief: string): string {
  const goal = /(?:^|\n)\s*Goal\s*[:：]\s*([^\n]+)/i.exec(brief)?.[1] ?? brief.split("\n").find((l) => l.trim()) ?? "";
  return goal.replace(/(?:~|\/)[\w.@-]*(?:\/[\w.@-]+)+\/?/g, (p) => fileName(p) || p).trim();
}

/**
 * The thread's items, oldest first. Turns keep the transcript's order; each turn sits at the time
 * its run started (else after its orders); helpers sit at the time they were handed work (running)
 * or answered (ended); what waits for the person and what is being done now come last.
 */
export function assembleThread(i: ThreadInput): ThreadItem[] {
  const apps = i.apps ?? {};
  const items: ThreadItem[] = [];
  const orders = [...i.orders].sort((a, b) => (instant(a.createdAt) || 0) - (instant(b.createdAt) || 0) || a.id - b.id);
  const byId = new Map(orders.map((o) => [o.id, o]));
  const runs = new Map(i.runs.map((r) => [r.id, r]));
  const runOfDelegation = (id: number) => i.runs.find((r) => new RegExp(`^\\s*〔Delegation #${id} `).test(r.message ?? ""));
  const turns = turnsOf(i.messages ?? []);
  const shown = new Set<number>();

  // An imported room's history comes first: it happened before the topic's first turn here.
  for (const [n, l] of (i.imported ?? []).entries()) {
    const at = instant(l.at) || 0;
    const text = l.text.trim();
    if (!text) continue;
    if (l.who === "person") items.push({ kind: "said", key: `imp-${n}`, at, text, voice: false });
    else items.push({ kind: "reply", key: `imp-${n}`, at, text });
  }

  const said = (o: Order) => {
    if (shown.has(o.id)) return;
    shown.add(o.id);
    items.push({ kind: "said", key: `o-${o.id}`, at: instant(o.createdAt) || 0, text: o.text, voice: o.via === "voice", orderId: o.id, ...(o.image ? { image: true } : {}) });
  };

  let clock = 0;
  const runsSeen = new Set<string>();
  turns.forEach((turn, n) => {
    const its = turn.orders.map((id) => byId.get(id)).filter((o): o is Order => !!o);
    for (const o of its) said(o);
    const ordersAt = Math.max(0, ...its.map((o) => instant(o.createdAt) || 0));
    const run = (its[0]?.runId ? runs.get(its[0].runId) : undefined) ?? (turn.delegation !== undefined ? runOfDelegation(turn.delegation) : undefined);
    const live = run && i.live?.runId === run.id ? i.live : null;
    let at = Math.max(clock + 1, run?.startedAt ?? 0, ordersAt + 1);
    if (turn.said) {
      items.push({ kind: "said", key: `u-${n}`, at, text: turn.said, voice: false });
      at++;
    }
    clock = at;
    const calls = live && live.calls.length > turn.calls.length ? live.calls : turn.calls;
    const text = live && !turn.text ? stripStatus(live.text).trim() : turn.text;
    const first = run && !runsSeen.has(run.id);
    if (run) runsSeen.add(run.id);
    const running = run?.status === "running";
    const { steps, more } = stepLines(calls, apps);
    if (steps.length || more || (first && run)) {
      items.push({ kind: "worked", key: `w-${n}`, at, startedAt: first ? run!.startedAt : null, endedAt: first ? run!.finishedAt : null, running: !!first && running, steps, more });
    }
    if (text) items.push({ kind: "reply", key: `r-${n}`, at: at + 0.5, text });
  });

  // Orders no turn has taken yet (waiting, or a transcript that is not there): their words, and
  // the running turn's work when the event stream already has some.
  for (const o of orders) {
    if (shown.has(o.id)) continue;
    said(o);
    const run = o.runId ? runs.get(o.runId) : undefined;
    const live = run && i.live?.runId === run.id ? i.live : null;
    if (live && !runsSeen.has(run!.id)) {
      runsSeen.add(run!.id);
      const at = Math.max(clock + 1, run!.startedAt, (instant(o.createdAt) || 0) + 1);
      clock = at;
      const { steps, more } = stepLines(live.calls, apps);
      items.push({ kind: "worked", key: `w-live`, at, startedAt: run!.startedAt, endedAt: run!.finishedAt, running: run!.status === "running", steps, more });
      const text = stripStatus(live.text).trim();
      if (text) items.push({ kind: "reply", key: "r-live", at: at + 0.5, text });
    }
  }

  // No transcript at all: the topic's summary stands in for the last reply.
  if (!turns.length && !i.live && i.topic.state !== "working" && i.topic.summary.trim() && !(i.topic.state === "failed" && orders.some((o) => o.waiting))) {
    items.push({ kind: "reply", key: "summary", at: (instant(i.topic.lastActiveAt) || 0) + 1, text: stripStatus(i.topic.summary).trim() });
  }

  // Helpers: one card each, where it was handed over (still going) or where it answered (ended).
  const ended = i.delegations.filter((d) => helperState(d.state) !== "running" && helperState(d.state) !== "waiting");
  const newest = ended.reduce<Delegation | null>((a, d) => (!a || (instant(d.endedAt) || 0) > (instant(a.endedAt) || 0) ? d : a), null);
  for (const d of i.delegations) {
    const state = helperState(d.state);
    const title = (i.members ?? {})[d.to.role] ?? d.to.title ?? d.to.role;
    const going = state === "running" || state === "waiting";
    const notes = d.notes ?? [];
    const result = [...notes].reverse().find((x) => x.kind === "result")?.text ?? "";
    const brief = notes.find((x) => x.kind === "brief")?.text ?? "";
    const at = going ? instant(d.createdAt) || 0 : instant(d.endedAt ?? undefined) || instant(d.createdAt) || 0;
    items.push({ kind: "helper", key: `d-${d.id}`, at, state, title, body: going ? briefGoal(brief) : stripStatus(result).trim(), open: !!newest && newest.id === d.id });
  }

  // A failed thing whose order never reached a turn.
  if (i.topic.state === "failed" && orders.some((o) => o.waiting)) items.push({ kind: "note", key: "not-started", at: Number.MAX_SAFE_INTEGER - 2, note: "not-started" });

  // What waits for the person, at the end of the thread (an approval carries no time of its own).
  for (const a of i.approvals) items.push({ kind: "ask", key: `a-${a.key}`, at: Number.MAX_SAFE_INTEGER - 1, approval: a });

  if (i.topic.state === "working") {
    const run = i.topic.runId ? runs.get(i.topic.runId) : undefined;
    const busy = i.delegations.find((d) => helperState(d.state) === "running");
    if (run && (run.status === "running" || i.live?.runId === run.id) && run.finishedAt === null) {
      const live = i.live?.runId === run.id ? i.live : null;
      const turn = live ? null : turns[turns.length - 1];
      items.push({ kind: "working", key: "working", at: Number.MAX_SAFE_INTEGER, since: run.startedAt, step: currentStep(live?.calls ?? turn?.calls ?? [], apps), stop: { kind: "run", runId: run.id } });
    } else if (busy) {
      const title = (i.members ?? {})[busy.to.role] ?? busy.to.title ?? busy.to.role;
      items.push({ kind: "working", key: "working", at: Number.MAX_SAFE_INTEGER, since: instant(busy.createdAt) || 0, step: null, helper: title, stop: { kind: "delegation", id: busy.id } });
    } else {
      items.push({ kind: "working", key: "working", at: Number.MAX_SAFE_INTEGER, since: instant(i.topic.lastActiveAt) || 0, step: null, stop: null });
    }
  }

  // Oldest first; equal times keep the order they were added in (the transcript's).
  return items.map((it, n) => ({ it, n })).sort((a, b) => a.it.at - b.it.at || a.n - b.n).map((x) => x.it);
}
