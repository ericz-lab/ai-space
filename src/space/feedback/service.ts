import { clientOf, clientLabel } from "./client.ts";
import { parseContext, parseImages, redact } from "./context.ts";
import { type FixResult, type FixTarget, fixMessage, parseResult, todoPlan, todoTitle } from "./prompt.ts";
import { join } from "node:path";
import { FIXER_AGENT } from "../agents/builtin.ts";
import { FixStartError, type FixOrders } from "./orders.ts";
import { FeedbackStore, recentView } from "./store.ts";
import type { TodoSink } from "./todo.ts";
import { type FeedbackImage, type FeedbackRow, type FeedbackSettings, LIMITS, MODEL_PATTERN, type ModelChoice, type RecentView, STATUSES, type Status, type StoredImage, TODO_SYNCED } from "./types.ts";

/**
 * Feedback from app pages to a fix (docs/feedback.md): a submission becomes a row; in `auto` mode
 * the Fix Engineer (`space/ui-fixer`) starts on it at once, in `later` mode it waits for a batch the
 * person starts in Settings. One fix runs per app at a time; feedback that arrives meanwhile is
 * queued and goes to the next run, together.
 *
 * A fix on this machine goes through Orders (docs/feedback.md#through-orders): it is an order for
 * the Fix Engineer, in a topic it leads, and a fix that is made ends as `done`. A fix on a peer keeps
 * the earlier path: an ai-todo task with the request, moved to review when fixed and accepted there.
 */

export class FeedbackError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type AppInfo = { title: string; zhTitle?: string; repo?: string; hasDeployCheck: boolean };

export type RunEnd = { status: string; error: string | null; text: string };

/** Starts the engineer on this machine ("") or a peer, and tells when its run ends. */
export type FixerPort = {
  start(machine: string, body: { message: string; model?: string; effort?: string; permissionMode: string }): Promise<string>;
  wait(machine: string, runId: string): Promise<RunEnd>;
};

export type FeedbackServiceOptions = {
  store: FeedbackStore;
  /** This space's name (SPACE_NAME): the machine the apps here run on. */
  name: string;
  app: (app: string) => AppInfo | undefined;
  /** ai-todo here or on a peer; undefined when neither has it. */
  todo: () => TodoSink | undefined;
  /** ai-todo at one place ("" here, else a peer): where a row's task was made. Defaults to `todo` when it is there. */
  todoAt?: (peer: string) => TodoSink | undefined;
  fixer: FixerPort;
  /** The peers the engineer may run on. */
  machines: () => string[];
  /**
   * The models the engineer can run on at a machine ("" here, else a peer): that machine's own chat
   * runtimes, not this one's. Undefined when it is not known (a peer that has not said).
   */
  models?: (machine: string) => ModelChoice[] | undefined;
  /** Orders on this machine (src/space/feedback/orders.ts). Absent: a fix here goes the ai-todo way too. */
  orders?: FixOrders;
  /** Where the pictures of a request that goes through Orders are kept; absent: they are not kept. */
  imageDir?: string;
  /** The panel's address (`https://panel.example`) for an app page's link to its order; empty: no link. */
  panelBase?: string;
  /** Takes a fix pushed from another machine (src/space/feedback/deploy.ts). */
  deploy?: (app: string) => Promise<{ ok: boolean; log: string }>;
  log?: (line: string) => void;
  now?: () => number;
};

export type Lang = "en" | "zh";
const WORDS = {
  started: { en: "Handed to the Fix Engineer (run {run}, {where}, {model}).", zh: "已交给修复工程师（run {run}，{where}，{model}）。" },
  model: { en: "model {model}", zh: "模型 {model}" },
  defaultModel: { en: "the machine's default model", zh: "机器的默认模型" },
  here: { en: "on this machine", zh: "在本机" },
  on: { en: "on {machine}", zh: "在 {machine}" },
  fixed: { en: "Fix Engineer: fixed, waiting for your review.", zh: "修复工程师：已修好，等你验收。" },
  fixedDone: { en: "Fixed.", zh: "已修好。" },
  needsPersonDone: { en: "Not an app fix: it needs you.", zh: "这不是 app 小修，需要你来决定。" },
  notFixedDone: { en: "Not fixed.", zh: "没有修好。" },
  needsPerson: { en: "Fix Engineer: not an app fix, needs you.", zh: "修复工程师：这不是 app 小修，需要你来决定。" },
  notFixed: { en: "Fix Engineer: not fixed.", zh: "修复工程师：没有修好。" },
  runFailed: { en: "The run ended with {status}: {error}", zh: "运行结束状态 {status}：{error}" },
  notStarted: { en: "The Fix Engineer could not start: {error}", zh: "修复工程师没能开始：{error}" },
  deployed: { en: "Deployed on {machine} from origin.", zh: "已在 {machine} 从 origin 拉取并部署。" },
  deployFailed: { en: "Not deployed on {machine}: {why}", zh: "没能在 {machine} 部署：{why}" },
  notPushed: { en: "Not deployed on {machine}: the engineer did not push the fix to origin.", zh: "没能在 {machine} 部署：修复工程师没有把修复推送到 origin。" },
  commit: { en: "Commit {commit}", zh: "提交 {commit}" },
  verified: { en: "Verified with before/after screenshots at `{before}` and `{after}` on {where}: {fixed} finding(s) fixed, {new} new.", zh: "已用修改前后的截图验证，在{where}的 `{before}` 和 `{after}`：修掉 {fixed} 个问题，新增 {new} 个。" },
  verifiedNoEvidence: { en: "The engineer says it verified the fix but gave no before/after screenshots.", zh: "修复工程师说已验证，但没有给出修改前后的截图。" },
  notVerified: { en: "Not verified: the engineer could not check the fix with before/after screenshots (the summary says why).", zh: "未验证：修复工程师没能用修改前后的截图检查这次修复（原因见上面的总结）。" },
  noEvidence: { en: "Not verified: the result carries no before/after screenshots.", zh: "未验证：结果里没有修改前后的截图。" },
  thisMachine: { en: "this machine", zh: "本机" },
  screenshot: { en: "Picture sent with the request.", zh: "随手改附带的截图。" },
} as const;

function say(lang: Lang, key: keyof typeof WORDS, vars: Record<string, string> = {}): string {
  return WORDS[key][lang].replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? "");
}

/**
 * What the engineer's screenshots say about a fix (skills/app-fix/SKILL.md, verify-app): a line for
 * the task and the row. A fix without them is not refused (a machine may have no Chrome), only
 * marked unverified; a result that is not a fix gets a line only when it carries screenshots.
 */
export function verification(lang: Lang, result: Pick<FixResult, "verified" | "evidence">, fixed: boolean, machine: string): string {
  const e = result.evidence;
  if (e && result.verified !== false) return say(lang, "verified", { before: e.before, after: e.after, fixed: String(e.findingsFixed), new: String(e.findingsNew), where: machine || say(lang, "thisMachine") });
  if (!fixed) return "";
  if (result.verified === true) return say(lang, "verifiedNoEvidence");
  if (result.verified === false) return say(lang, "notVerified");
  return say(lang, "noEvidence");
}

/**
 * How often the rows waiting on a person look at their tasks, and how long a read waits for that. A
 * row nothing happened to for `quietMs` asks once in `quietEveryMs`: every question is a call in the
 * bus's history, which old rows would otherwise fill.
 */
export const TODO_SYNC = { everyMs: 60_000, waitMs: 2_500, batch: 200, parallel: 6, quietMs: 86400_000, quietEveryMs: 3600_000 } as const;
/** A row whose task could not be made (ai-todo did not answer) is tried again with the sync: this many at a time, for this long. */
export const TODO_RETRY = { batch: 5, forMs: 7 * 86400_000 } as const;
/** How such a row's note starts (`submit` writes it); a space with no ai-todo at all is not tried again. */
const TODO_FAILED = "ai-todo: ";

const langOf = (r: FeedbackRow): Lang => (/^zh/i.test(r.context.lang) || /[一-鿿]/.test(r.text) ? "zh" : "en");
/** The app's name in the language the feedback was written in. */
const titleFor = (info: AppInfo, r: FeedbackRow): string => (langOf(r) === "zh" && info.zhTitle ? info.zhTitle : info.title);

export class FeedbackService {
  private readonly store: FeedbackStore;
  private readonly now: () => number;
  /** Apps with a fix running, by app. */
  private readonly active = new Map<string, Promise<void>>();
  /** Rows `submit` is still making the task or keeping the pictures of: no fix takes them yet. */
  private readonly preparing = new Set<number>();
  /** When each quiet row last asked for its task (TODO_SYNC.quietEveryMs). */
  private readonly askedAt = new Map<number, number>();
  private syncing: Promise<void> | null = null;
  private syncedAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly opts: FeedbackServiceOptions) {
    this.store = opts.store;
    this.now = opts.now ?? Date.now;
  }

  settings(): FeedbackSettings {
    return this.store.settings();
  }

  saveSettings(patch: unknown): FeedbackSettings {
    const p = patch as Partial<FeedbackSettings> | null;
    if (p && typeof p.machine === "string" && p.machine && !this.opts.machines().includes(p.machine)) throw new FeedbackError(400, `${p.machine} is not a peer of this space`);
    try {
      return this.store.saveSettings(patch);
    } catch (e) {
      throw new FeedbackError(400, (e as Error).message);
    }
  }

  /** Whether `app`'s pages show the button. */
  enabledFor(app: string, s = this.settings()): boolean {
    if (!s.enabled) return false;
    const own = s.apps[app];
    return own ? own === "on" : s.appsDefault;
  }

  /** What the script reads at load: nothing about the settings beyond what the button needs. */
  config(app: string, ua: string) {
    const s = this.settings();
    const info = this.opts.app(app);
    const on = Boolean(info) && this.enabledFor(app, s);
    if (!on) return { ok: true, enabled: false };
    const client = clientOf(ua);
    const models = this.modelChoices();
    return {
      ok: true,
      enabled: true,
      mode: s.mode,
      errors: s.errors,
      app: { name: app, title: info!.title, zh: info!.zhTitle ?? info!.title },
      // Where the fix may run, when there is a choice: this machine first, then its peers.
      ...(this.opts.machines().length ? { machine: this.machineFor(s.machine), machines: [{ value: "", label: this.opts.name }, ...this.opts.machines().map((m) => ({ value: m, label: m }))] } : {}),
      // The models it may run on, by machine: Settings' model, and what each machine offers.
      ...(Object.keys(models).length ? { model: s.model, models } : {}),
      client: { kind: client.kind, en: clientLabel(client, "en"), zh: clientLabel(client, "zh") },
      shortcut: "Alt+Shift+F",
    };
  }

  /**
   * The models the engineer can run on, by machine ("" this one, then each peer that said): the
   * machine it runs on decides, so a hub whose own runtimes differ from a peer's offers the peer's.
   */
  modelChoices(): Record<string, ModelChoice[]> {
    const out: Record<string, ModelChoice[]> = {};
    for (const m of ["", ...this.opts.machines()]) {
      const list = this.opts.models?.(m);
      if (list) out[m] = list;
    }
    return out;
  }

  recent(app: string): RecentView[] {
    return this.store.list({ app, limit: 5 }).map((r) => recentView(r, this.opts.panelBase));
  }

  list(limit = 50): FeedbackRow[] {
    return this.store.list({ limit });
  }

  counts(): Record<Status, number> {
    const out = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
    for (const [status, n] of this.store.counts()) if (status in out) out[status] = n;
    return out;
  }

  /**
   * Follow the tasks of rows that wait on a person (`later`, `review`, `failed`, `skipped`): a task
   * done in ai-todo makes its row `accepted`, a task dropped or deleted makes it `dropped`. At most
   * once a minute unless forced; calls made meanwhile share the one running.
   */
  syncTodos(force = false): Promise<void> {
    if (this.syncing) return this.syncing;
    if (!force && this.now() - this.syncedAt < TODO_SYNC.everyMs) return Promise.resolve();
    this.syncedAt = this.now();
    this.syncing = this.followTodos()
      .catch((e) => this.log(`todo sync: ${(e as Error).message}`))
      .finally(() => {
        this.syncing = null;
      });
    return this.syncing;
  }

  /** Before a list is read: the sync, waited for briefly so a slow ai-todo never holds the page. */
  async refresh(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.syncTodos(), new Promise<void>((r) => (timer = setTimeout(r, TODO_SYNC.waitMs)))]);
    clearTimeout(timer);
  }

  /**
   * The tasks that could not be made when the feedback came in (ai-todo was restarting or unreachable):
   * made now, where the fix would run. The row then waits (`later`) instead of starting a fix long after
   * the person asked, and its pictures are gone with the request that carried them.
   */
  private async retryTodos(): Promise<void> {
    const since = this.now() - TODO_RETRY.forMs;
    const rows = this.store.list({ status: ["recorded"], limit: 500 }).filter((r) => r.todoId === null && r.createdAt >= since && (r.note ?? "").startsWith(TODO_FAILED)).slice(0, TODO_RETRY.batch);
    for (const r of rows) {
      const info = this.opts.app(r.app);
      if (!info) continue;
      const runOn = r.fixMachine ?? this.settings().machine;
      const sink = (runOn ? this.opts.todoAt?.(runOn) : undefined) ?? this.opts.todo();
      if (!sink) continue;
      try {
        const todoId = await sink.add({ title: todoTitle(r, titleFor(info, r)), notes: this.notes(r, info), tags: ["feedback", r.app] });
        // Submitted again meanwhile, or another sync got there first: leave that one.
        if (this.store.get(r.id)?.todoId !== null) continue;
        const row = this.store.patch(r.id, { status: "later", note: null, todoId, todoPeer: sink.peer, todoUrl: sink.url(todoId) })!;
        const fixer = this.fixerLine(row);
        await sink.plan(todoId, todoPlan(row, titleFor(info, row), { images: 0, fixer })).catch((e) => this.log(`#${row.id}: plan: ${(e as Error).message}`));
        this.log(`#${r.id}: task made on a later try (${sink.peer || "here"} #${todoId})`);
      } catch (e) {
        this.store.patch(r.id, { note: `${TODO_FAILED}${(e as Error).message}`.slice(0, 500) });
      }
    }
  }

  private async followTodos(): Promise<void> {
    await this.retryTodos();
    const now = this.now();
    const due = (r: FeedbackRow) => now - r.updatedAt < TODO_SYNC.quietMs || now - (this.askedAt.get(r.id) ?? Number.NEGATIVE_INFINITY) >= TODO_SYNC.quietEveryMs;
    const rows = this.store.list({ status: [...TODO_SYNCED], withTask: true, limit: 500 }).filter(due).slice(0, TODO_SYNC.batch);
    const sinks = new Map<string, TodoSink | undefined>();
    const sinkAt = (r: FeedbackRow) => {
      if (!sinks.has(r.todoPeer)) sinks.set(r.todoPeer, this.sinkOf(r));
      return sinks.get(r.todoPeer);
    };
    const one = async (r: FeedbackRow) => {
      const sink = sinkAt(r);
      if (!sink) return;
      this.askedAt.set(r.id, now);
      const status = await sink.taskStatus(r.todoId!);
      const next: Status | null = status === "done" ? "accepted" : status === "dropped" || status === "gone" ? "dropped" : null;
      if (!next) return;
      // A fix may have started while ai-todo answered.
      const cur = this.store.get(r.id);
      if (cur && TODO_SYNCED.includes(cur.status)) this.store.patch(r.id, { status: next });
    };
    for (let i = 0; i < rows.length; i += TODO_SYNC.parallel) await Promise.all(rows.slice(i, i + TODO_SYNC.parallel).map(one));
  }

  /** A submission from a page of `app` (named by the router, never by the page). */
  async submit(app: string, body: unknown, ua: string): Promise<{ id: number; status: Status; todoId: number | null; todoUrl: string | null; repeated?: boolean }> {
    const info = this.opts.app(app);
    if (!info) throw new FeedbackError(404, "unknown app");
    const s = this.settings();
    if (!this.enabledFor(app, s)) throw new FeedbackError(403, "Fix this is turned off for this app");
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const text = typeof b.text === "string" ? redact(b.text.replace(/\r\n/g, "\n").trim()) : "";
    if (!text) throw new FeedbackError(400, "text is required");
    if (text.length > LIMITS.text) throw new FeedbackError(400, `text is longer than ${LIMITS.text} characters`);
    const mode = b.mode === "later" ? "later" : b.mode === "now" ? "auto" : s.mode;
    // The page may name the machine the fix runs on: this one ("") or a peer; left out, Settings decide.
    let fixMachine: string | null = null;
    if (b.machine !== undefined && b.machine !== null) {
      if (typeof b.machine !== "string" || (b.machine && !this.opts.machines().includes(b.machine))) throw new FeedbackError(400, "machine must be this space or one of its peers");
      fixMachine = b.machine;
    }
    // And the model: one that machine offers, or "" for its default; left out, Settings decide.
    let fixModel: string | null = null;
    if (b.model !== undefined && b.model !== null) {
      if (typeof b.model !== "string" || (b.model && !MODEL_PATTERN.test(b.model))) throw new FeedbackError(400, "model must be empty (the machine's default) or runtime/model");
      const offered = b.model ? this.opts.models?.(fixMachine ?? s.machine) : undefined;
      if (offered && !offered.some((o) => o.value === b.model)) throw new FeedbackError(400, `model ${b.model} is not offered on ${(fixMachine ?? s.machine) || this.opts.name}`);
      fixModel = b.model;
    }
    let images;
    try {
      images = parseImages(b.images);
    } catch (e) {
      throw new FeedbackError(400, (e as Error).message);
    }
    const context = parseContext(b.context);
    if (!s.errors) context.errors = [];
    const repeated = this.store.duplicate(app, text, context.path);
    if (repeated) return { id: repeated.id, status: repeated.status, todoId: repeated.todoId, todoUrl: repeated.todoUrl, repeated: true };
    if (this.store.countSince(app, this.now() - 3600_000) >= LIMITS.perHour) throw new FeedbackError(429, `at most ${LIMITS.perHour} requests per app in an hour`);

    const { id } = this.store.add({ app, text, context, client: clientOf(ua), status: mode === "later" ? "later" : "queued", fixMachine, fixModel });
    this.preparing.add(id);
    try {
      await this.prepare(id, info, images, s);
    } finally {
      this.preparing.delete(id);
    }
    // As it is now: a batch started from Settings may have taken a `later` one meanwhile.
    if (this.store.get(id)!.status === "queued") this.schedule(app);
    const row = this.store.get(id)!;
    return { id, status: row.status, todoId: row.todoId, todoUrl: row.todoUrl };
  }

  /** What a stored request needs before a fix can take it: its pictures as files (Orders), or its ai-todo task. */
  private async prepare(id: number, info: AppInfo, images: FeedbackImage[], s: FeedbackSettings): Promise<void> {
    let row = this.store.get(id)!;
    // A fix on this machine is an order for the Fix Engineer: no task; the pictures are kept until it is handed over.
    if (this.viaOrders(row, s)) {
      if (images.length) this.store.patch(id, { images: await this.keep(id, images) });
      return;
    }
    // The task goes where the engineer will work, so the task and its fix are on one machine's list;
    // a machine without ai-todo leaves it to this space's own, then to any peer's.
    const runOn = this.machineOf(row, s);
    const sink = (runOn ? this.opts.todoAt?.(runOn) : undefined) ?? this.opts.todo();
    if (!sink) {
      this.store.patch(id, { status: "recorded", note: "no ai-todo on this space or its peers" });
      return;
    }
    try {
      const todoId = await sink.add({ title: todoTitle(row, titleFor(info, row)), notes: this.notes(row, info), tags: ["feedback", row.app] });
      row = this.store.patch(row.id, { todoId, todoPeer: sink.peer, todoUrl: sink.url(todoId) })!;
    } catch (e) {
      // The feedback is kept; without a task the engineer has nothing to report to.
      this.log(`#${row.id}: no todo: ${(e as Error).message}`);
      this.store.patch(id, { status: "recorded", note: `${TODO_FAILED}${(e as Error).message}`.slice(0, 500) });
      return;
    }
    const fixer = this.fixerLine(row, s);
    await sink.plan(row.todoId!, todoPlan(row, titleFor(info, row), { images: images.length, fixer })).catch((e) => this.log(`#${row.id}: plan: ${(e as Error).message}`));
    if (images.length) await sink.record(row.todoId!, say(langOf(row), "screenshot"), images).catch((e) => this.log(`#${row.id}: picture: ${(e as Error).message}`));
  }

  /**
   * Start the waiting feedback now: the `later` ones of one app (or every app), or the given rows
   * again (a failed fix, or one the person rejected in ai-todo). An empty list is no rows, not all.
   */
  fix(sel: { app?: string; ids?: number[] }): { queued: number } {
    const rows = sel.ids
      ? sel.ids.map((id) => this.store.get(id)).filter((r): r is FeedbackRow => !!r && r.status !== "fixing" && r.status !== "queued" && (r.todoId !== null || this.viaOrders(r)))
      : this.store.list({ status: ["later"], limit: 500, ...(sel.app ? { app: sel.app } : {}) });
    for (const r of rows) this.store.patch(r.id, { status: "queued" });
    for (const app of new Set(rows.map((r) => r.app))) this.schedule(app);
    return { queued: rows.length };
  }

  /** At boot: a local fix that was running died with the old process; a peer's goes on, so it is watched again. */
  resume(): void {
    const byRun = new Map<string, FeedbackRow[]>();
    for (const r of this.store.interrupted()) {
      if (!r.runMachine || !r.runId) {
        this.store.patch(r.id, { status: "failed", note: "ai-space restarted during the fix; start it again in Settings" });
        continue;
      }
      byRun.set(`${r.runMachine}\0${r.runId}`, [...(byRun.get(`${r.runMachine}\0${r.runId}`) ?? []), r]);
    }
    for (const rows of byRun.values()) {
      const app = rows[0]!.app;
      const done = this.watch(app, rows, rows[0]!.runMachine, rows[0]!.runId!).finally(() => this.afterRun(app));
      this.active.set(app, done);
    }
    for (const app of new Set(this.store.list({ status: ["queued"], limit: 500 }).map((r) => r.app))) this.schedule(app);
  }

  /** Resolves when no fix is running (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.active.size) await Promise.all([...this.active.values()]);
  }

  private notes(r: FeedbackRow, info: AppInfo): string {
    return [`${titleFor(info, r)} · ${r.context.path || "/"} · ${clientLabel(r.client, langOf(r))}`, r.context.viewport.w ? `${r.context.viewport.w}×${r.context.viewport.h} · ${r.context.theme} · ${r.context.lang}` : ""].filter(Boolean).join("\n");
  }

  private log(line: string): void {
    (this.opts.log ?? ((l: string) => console.error(`[feedback] ${l}`)))(line);
  }

  /**
   * Whether a row's fix goes through Orders: it runs on this machine and has no ai-todo task (a row
   * from before Orders took these keeps its task and that path).
   */
  private viaOrders(r: FeedbackRow, s = this.settings()): boolean {
    return Boolean(this.opts.orders) && !this.machineOf(r, s) && r.todoId === null;
  }

  /** Keep a request's pictures as files, for the engineer's turn; one that cannot be written is left out. */
  private async keep(id: number, images: FeedbackImage[]): Promise<StoredImage[]> {
    const dir = this.opts.imageDir;
    if (!dir) return [];
    const out: StoredImage[] = [];
    for (const [i, img] of images.entries()) {
      const path = join(dir, `${id}-${i + 1}.${img.name.split(".").pop()}`);
      try {
        await Bun.write(path, img.bytes);
        out.push({ path, type: img.type, name: img.name });
      } catch (e) {
        this.log(`#${id}: picture not kept: ${(e as Error).message}`);
      }
    }
    return out;
  }

  /** A row's machine: the person's choice, else Settings'. */
  private machineOf(r: FeedbackRow, s = this.settings()): string {
    return r.fixMachine ?? s.machine;
  }

  /**
   * A row's model on its machine: the person's choice, else Settings'. One that machine does not
   * offer (Settings name a runtime the hub has and the peer has not) gives way to the machine's
   * default ("") rather than a run that cannot start.
   */
  private modelOf(r: FeedbackRow, s = this.settings()): string {
    const wanted = r.fixModel ?? s.model;
    const offered = wanted ? this.opts.models?.(this.machineOf(r, s)) : undefined;
    return offered && !offered.some((o) => o.value === wanted) ? "" : wanted;
  }

  /** The task's line about who fixes it: the engineer, where, on which model. */
  private fixerLine(r: FeedbackRow, s = this.settings()): string {
    const machine = this.machineOf(r, s);
    const model = this.modelOf(r, s);
    return `Fix Engineer: ${FIXER_AGENT}${machine ? ` on ${machine}` : ""}${model ? ` (${model})` : ""}.`;
  }

  /** The default the button shows: Settings' machine while it is still a peer, else this one. */
  private machineFor(m: string): string {
    return m && this.opts.machines().includes(m) ? m : "";
  }

  /**
   * Start the app's queued feedback unless a fix of the app is running; that one starts the next.
   * One run goes to one machine on one model: the oldest row's; rows meant for another wait for the next.
   */
  private schedule(app: string): void {
    if (this.active.has(app)) return;
    const s = this.settings();
    const queued = this.store.list({ app, status: ["queued"], limit: 100 }).filter((r) => !this.preparing.has(r.id)).reverse();
    if (!queued.length) return;
    const machine = this.machineOf(queued[0]!, s);
    const model = this.modelOf(queued[0]!, s);
    // Through Orders, a row tried before goes on in its own topic: rows of one run share the topic, or have none yet.
    const desk = (r: FeedbackRow) => (this.viaOrders(r, s) ? `order:${r.topicId ?? ""}` : "todo");
    const rows = queued.filter((r) => this.machineOf(r, s) === machine && this.modelOf(r, s) === model && desk(r) === desk(queued[0]!)).slice(0, 20);
    const done = this.dispatch(app, rows, machine, model)
      .catch((e) => this.log(`${app}: ${(e as Error).message}`))
      .finally(() => this.afterRun(app));
    this.active.set(app, done);
  }

  private afterRun(app: string): void {
    this.active.delete(app);
    this.schedule(app);
  }

  /** ai-todo where a row's task was made (this space or a peer): rows of one run may have theirs in different places. */
  private sinkOf(r: FeedbackRow): TodoSink | undefined {
    if (this.opts.todoAt) return this.opts.todoAt(r.todoPeer);
    const s = this.opts.todo();
    return s?.peer === r.todoPeer ? s : undefined;
  }

  private async dispatch(app: string, rows: FeedbackRow[], machine: string, model: string): Promise<void> {
    const s = this.settings();
    const info = this.opts.app(app);
    const lang = langOf(rows[0]!);
    const fail = async (note: string) => {
      for (const r of rows) {
        this.store.patch(r.id, { status: "failed", note: note.slice(0, 1000) });
        if (r.todoId !== null) await this.sinkOf(r)?.record(r.todoId, note).catch(() => {});
      }
    };
    if (!info) return fail(`${app} is no longer registered here`);
    if (this.opts.orders && this.viaOrders(rows[0]!, s)) return this.dispatchOrder(this.opts.orders, app, info, rows, model, s);
    if (machine && !this.opts.machines().includes(machine)) return fail(`the Fix Engineer's machine ${machine} is not a peer of this space`);
    // A second try carries the task's records: the last attempt's report, the person's reason for rejecting it.
    const history = new Map<number, string[]>();
    for (const r of rows) {
      const sink = r.runId && r.todoId !== null ? this.sinkOf(r) : undefined;
      if (!sink) continue;
      const task = await sink.task(r.todoId!);
      if (task) history.set(r.id, task.records.slice(0, 5).map((x) => `${x.createdAt} (${x.source}): ${x.content.slice(0, 800)}`));
    }
    const target: FixTarget = { app, appTitle: info.title, appMachine: this.opts.name, sameMachine: !machine, ...(info.repo ? { repo: info.repo } : {}), hasDeployCheck: info.hasDeployCheck };
    let runId: string;
    try {
      runId = await this.opts.fixer.start(machine, { message: fixMessage(target, rows, history), ...(model ? { model } : {}), effort: s.effort, permissionMode: "bypassPermissions" });
    } catch (e) {
      return fail(say(lang, "notStarted", { error: (e as Error).message.slice(0, 500) }));
    }
    for (const r of rows) {
      this.store.patch(r.id, { status: "fixing", runId, runMachine: machine, note: null });
      const sink = r.todoId !== null ? this.sinkOf(r) : undefined;
      if (r.todoId !== null && sink) {
        await sink.status(r.todoId, "doing").catch(() => false);
        await sink.record(r.todoId, say(lang, "started", { run: runId, where: machine ? say(lang, "on", { machine }) : say(lang, "here"), model: model ? say(lang, "model", { model }) : say(lang, "defaultModel") })).catch(() => {});
      }
    }
    await this.watch(app, rows.map((r) => this.store.get(r.id)!), machine, runId);
  }

  /**
   * Hand the rows to the Fix Engineer as one order (src/space/feedback/orders.ts): the orders service
   * opens the topic, or goes on in the one of an earlier try, and starts the turn; then the run is
   * watched as any fix.
   */
  private async dispatchOrder(orders: FixOrders, app: string, info: AppInfo, rows: FeedbackRow[], model: string, s: FeedbackSettings): Promise<void> {
    const first = rows[0]!;
    const lang = langOf(first);
    const title = titleFor(info, first);
    const target: FixTarget = { app, appTitle: info.title, appMachine: this.opts.name, sameMachine: true, ...(info.repo ? { repo: info.repo } : {}), hasDeployCheck: info.hasDeployCheck };
    // A second try in a new topic has no conversation to remember the first: its note goes along.
    const history = new Map(rows.filter((r) => r.runId && r.note).map((r): [number, string[]] => [r.id, [`${new Date(r.updatedAt).toISOString()}: ${r.note!.slice(0, 800)}`]]));
    const words = rows.length === 1 ? first.text : rows.map((r) => `#${r.id} ${r.text}`).join("\n\n");
    let image: { bytes: Uint8Array } | undefined;
    const picture = rows.flatMap((r) => r.images)[0];
    if (picture) {
      try {
        image = { bytes: await Bun.file(picture.path).bytes() };
      } catch (e) {
        this.log(`#${first.id}: picture not read: ${(e as Error).message}`);
      }
    }
    let started: Awaited<ReturnType<FixOrders["start"]>>;
    try {
      started = await orders.start({
        text: `${words}\n\n${title} · ${first.context.path || "/"}`.slice(0, 20_000),
        brief: fixMessage(target, rows, history),
        title: `${todoTitle(first, title)}${rows.length > 1 ? ` (+${rows.length - 1})` : ""}`,
        ...(first.topicId !== null ? { topicId: first.topicId } : {}),
        ...(model ? { model } : {}),
        effort: s.effort,
        ...(image ? { image } : {}),
      });
    } catch (e) {
      const note = say(lang, "notStarted", { error: (e as Error).message.slice(0, 500) });
      for (const r of rows) this.store.patch(r.id, { status: "failed", note, ...(e instanceof FixStartError && e.topicId !== null ? { topicId: e.topicId } : {}) });
      return;
    }
    for (const r of rows) this.store.patch(r.id, { status: "fixing", runId: started.runId, runMachine: "", orderId: started.orderId, topicId: started.topicId, note: null });
    await this.watch(app, rows.map((r) => this.store.get(r.id)!), "", started.runId);
  }

  /** Wait for the run, then report it on every row and its task, or on its topic in Orders. */
  private async watch(app: string, rows: FeedbackRow[], machine: string, runId: string): Promise<void> {
    const lang = langOf(rows[0]!);
    let end: RunEnd;
    try {
      end = await this.opts.fixer.wait(machine, runId);
    } catch (e) {
      end = { status: "error", error: (e as Error).message, text: "" };
    }
    const result: FixResult = parseResult(end.text, rows.map((r) => r.id));
    const extra: string[] = [];
    if (end.status !== "done") {
      extra.push(say(lang, "runFailed", { status: end.status, error: (end.error ?? "").slice(0, 500) }));
      for (const it of result.items) if (it.status === "fixed") it.status = "not-fixed";
    }
    // A fix made elsewhere reaches this machine through the app's origin and its deploy remote.
    let deployFailed = false;
    if (machine && result.items.some((i) => i.status === "fixed") && !result.pushed) {
      extra.push(say(lang, "notPushed", { machine: this.opts.name }));
      deployFailed = true;
    } else if (machine && result.items.some((i) => i.status === "fixed") && this.opts.deploy) {
      const d = await this.opts.deploy(app).catch((e) => ({ ok: false, log: (e as Error).message }));
      extra.push(d.ok ? say(lang, "deployed", { machine: this.opts.name }) : say(lang, "deployFailed", { machine: this.opts.name, why: d.log.split("\n")[0] ?? "" }));
      if (d.log) extra.push(d.log.split("\n").slice(-12).join("\n"));
      deployFailed = !d.ok;
    }
    for (const r of rows) {
      const it = result.items.find((i) => i.id === r.id)!;
      // Through Orders nothing is accepted: a fix that is made is done, and what is not right is said in its topic.
      const viaOrder = r.orderId !== null && r.todoId === null;
      // Fixed on the engineer's machine only is not fixed where the person looks.
      const shipped = it.status === "fixed" && !deployFailed;
      const status: Status = shipped ? (viaOrder ? "done" : "review") : it.status === "needs-person" ? "skipped" : "failed";
      const head = shipped ? say(lang, "fixed") : it.status === "needs-person" ? say(lang, "needsPerson") : say(lang, "notFixed");
      const proof = verification(lang, result, it.status === "fixed", machine);
      const lines = [head, result.summary, it.note ?? "", proof, ...extra, result.commit ? say(lang, "commit", { commit: result.commit }) : "", `run ${runId}${machine ? ` · ${machine}` : ""}`].filter(Boolean);
      this.store.patch(r.id, { status, note: [it.note, result.summary, proof, ...extra].filter(Boolean).join("\n").slice(0, 2000) || null });
      const sink = r.todoId !== null ? this.sinkOf(r) : undefined;
      if (r.todoId === null || !sink) continue;
      await sink.record(r.todoId, lines.join("\n\n")).catch((e) => this.log(`#${r.id}: record: ${(e as Error).message}`));
      if (status === "review") await sink.status(r.todoId, "review").catch(() => false);
    }
    // The topic says what the fix came to: it waits for the person when a request needs one.
    const topicId = rows.find((r) => r.orderId !== null && r.todoId === null)?.topicId;
    if (topicId != null && this.opts.orders) {
      const state = result.items.some((i) => i.status === "needs-person") ? "needs-you" : result.items.every((i) => i.status === "fixed") ? "done" : "failed";
      const head = say(lang, state === "done" ? "fixedDone" : state === "needs-you" ? "needsPersonDone" : "notFixedDone");
      this.opts.orders.conclude(topicId, state, [head, result.summary, verification(lang, result, state === "done", machine), ...extra].filter(Boolean).join(" "));
    }
  }
}
