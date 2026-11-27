/**
 * A stand-in Space for screenshots and tests: the routes the client reads, answered from fixtures.
 *
 *   bun desktop/electron/dev/fake-space.ts [--port 8790] [--mode full|empty|signin|unsupported|error|not-a-space]
 *   AI_SPACE_URL=http://127.0.0.1:8790 bun run electron:dev
 *
 * `full` has a thing in every state: needs-you with an approval (and one with a question to pick),
 * working, done (with a Markdown result), failed. Writes are recorded in `calls` and change
 * nothing real; this never talks to a real Space.
 *
 * Phase 2 adds what the capsule and the new pages use:
 *   GET  /api/voice                    {transcribe}: `speech` "live" | "clip" (no live route) | "none"
 *   WS   /api/voice/realtime            the live protocol, scripted: loading, ready, a partial every
 *        (alias /api/speech/live)       few frames, finals, done on stop (docs/speech.md)
 *   POST /api/voice/transcribe         multipart file + language → {text}
 *   POST /api/orders                   {text,id,via,topic?} → a new thing on Home (a repeated id
 *                                      answers the first order; an unknown topic is 404)
 *   GET  /api/tasks, PATCH /api/tasks/:id {enabled}, GET /api/tasks/:id/runs
 *   GET  /api/apps, GET /api/apps/:id/icon
 *   app "ai-usage": a public tunnel hostname (usage.example.invalid, which never resolves) and its
 *        own server on a loopback port (`service.port`, a small server started here), as this
 *        Mac's tunnelled apps are listed; the window must open the loopback one
 *
 * Design version 16 (the thread) adds, mirroring the real shapes:
 *   GET  /api/orders/topics/:id        several orders, delegations with notes (threads below)
 *   GET  <director>/sessions/:sid      multi-turn transcripts with every kind of tool call
 *   GET  <director>/runs               runs with startedAt / finishedAt, per session
 *   POST <director>/runs/:id/stop, POST /api/delegations/:id/stop
 *   GET  /api/orders/:id/image         a small PNG
 *   GET  /api/team, PUT /api/team      the Director's permission and model, the model options
 *   run-12's event stream stays open with tool calls (the working thread)
 *
 * The app view (dev/app-view-check.ts) adds an app page on the Space's own origin and a record of
 * which requests carried a credential:
 *   GET  /apps/notes/, /apps/notes/page2   a probe page: a same-origin link, an external link, a
 *                                          target=_blank link, and on load a fetch, an SSE stream
 *                                          and a WebSocket back to the Space, written into #log
 *   GET  /apps/notes/probe, /apps/notes/sse, WS /apps/notes/ws   answer "auth=yes|no"
 *   GET  /_space/apps/gw                   303 to `gatewayUrl` (as the package gateway's ticket)
 *   GET  /apps/notes/slow                  the probe page after 4 s (closing the window mid-load)
 * `requireAuth`: those paths want that bearer (a page load without it is sent to `/?next=`).
 */
const MIN = 60_000;

export type FakeMode = "full" | "empty" | "signin" | "unsupported" | "error" | "not-a-space";

export type FakeSpeech = "live" | "clip" | "none";

export type FakeSpace = {
  url: string;
  port: number;
  calls: { method: string; path: string; body: unknown; auth: string | null; origin: string | null }[];
  /** Requests to the app paths (/apps/…, /_space/…): did they carry an Authorization header? */
  hits: { method: string; path: string; kind: string; auth: string | null }[];
  /** Live speech sessions: what the client sent. */
  live: { start: unknown; audioBytes: number; stopped: boolean; cancelled: boolean; origin: string | null; auth: string | null }[];
  stop: () => void;
};

/** What the scripted recogniser "hears", in pieces: partials grow, then each segment is final. */
export const FAKE_HEARD = { zh: ["查一下下周五", "去杭州的高铁，", "列个表"], en: ["Find trains ", "to Hangzhou next Friday ", "and make a table"] };

function taskFixtures(now: number) {
  const at = (ms: number) => new Date(now + ms).toISOString();
  const H = 60 * MIN;
  return [
    { id: "core:weekly-report", app: "space", name: "weekly-report", description: "每周五下午五点提醒我交周报", source: "core", orphaned: false, enabled: true, schedule: { kind: "cron", expr: "0 17 * * 5" }, triggers: [], state: { nextRunAt: at(2 * 24 * H), lastRunAt: at(-5 * 24 * H), lastStatus: "ok" } },
    { id: "core:morning-news", app: "space", name: "morning-news", description: "每天早上九点把科技新闻整理成五条", source: "core", orphaned: false, enabled: true, schedule: { kind: "cron", expr: "0 9 * * *" }, triggers: [], state: { nextRunAt: at(14 * H), lastRunAt: at(-10 * H), lastStatus: "ok" } },
    { id: "core:bills", app: "space", name: "bills", description: "每月 1 号导出上个月的账单", source: "core", orphaned: false, enabled: true, schedule: { kind: "cron", expr: "0 10 1 * *" }, triggers: [], state: { nextRunAt: at(4 * 24 * H), lastRunAt: at(-26 * 24 * H), lastStatus: "error", lastError: "网银要先登录" } },
    { id: "core:backup", app: "doc-shelf", name: "backup", description: "", source: "app", orphaned: false, enabled: true, schedule: { kind: "every", everyMs: 6 * H }, triggers: [], state: { nextRunAt: at(2 * H), lastRunAt: at(-4 * H), lastStatus: "ok", runningAt: at(-MIN) } },
    { id: "core:workdays", app: "space", name: "standup", description: "工作日早上十点提醒我开站会", source: "core", orphaned: false, enabled: false, schedule: { kind: "cron", expr: "0 10 * * 1-5" }, triggers: [], state: {} },
    { id: "core:old", app: "gone-app", name: "old", description: "an app that is gone", source: "app", orphaned: true, enabled: true, schedule: { kind: "manual" }, triggers: [], state: {} },
  ];
}

const APP_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#111112" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="3.5"/><path d="M8.5 12.2l2.4 2.4 4.6-5"/></svg>`;

function appFixtures() {
  return [
    { id: "todo", name: "todo", title: "Todo", description: "Lists and reminders", i18n: { zh: { title: "待办", description: "清单和提醒" } }, icon: "/api/apps/todo/icon", url: "/apps/todo/?lang={lang}&accent={accent}", hidden: false },
    { id: "calendar", name: "calendar", title: "Calendar", i18n: { zh: { title: "日历" } }, icon: "📅", url: "http://127.0.0.1:9/calendar", hidden: false },
    { id: "notes", name: "notes", title: "Notes", i18n: { zh: { title: "笔记" } }, icon: "", url: "/apps/notes/", hidden: false },
    { id: "doc-shelf", name: "doc-shelf", title: "Doc Shelf", i18n: { zh: { title: "文档架" } }, icon: "/api/apps/doc-shelf/icon", hidden: false },
    { id: "secret", name: "secret", title: "Hidden", icon: "", url: "/apps/secret/", hidden: true },
  ];
}

function fixtures(now: number) {
  const iso = (ago: number) => new Date(now - ago).toISOString();
  type FakeTopic = { id: number; title: string; sessionId: string | null; runId: string | null; state: string; summary: string; createdAt: string; lastActiveAt: string; archived: boolean; orders: number };
  const topics: FakeTopic[] = [
    { id: 11, title: "给项目组发周报", sessionId: "s-11", runId: "run-11", state: "needs-you", summary: "周报写好了，要发给项目组的 3 个人。", createdAt: iso(5 * MIN), lastActiveAt: iso(20_000), archived: false, orders: 1 },
    { id: 12, title: "杭州高铁", sessionId: "s-12", runId: "run-12", state: "working", summary: "", createdAt: iso(3 * MIN), lastActiveAt: iso(2 * MIN), archived: false, orders: 1 },
    { id: 13, title: "整理桌面截图", sessionId: "s-13", runId: "run-13", state: "done", summary: "整理好了：桌面上的 24 张截图都在「截图 11 月」文件夹里。\n\n- 按日期命名\n- 重复的 3 张放进了「重复」子文件夹", createdAt: iso(40 * MIN), lastActiveAt: iso(10 * MIN), archived: false, orders: 1 },
    { id: 14, title: "竞品定价对比", sessionId: "s-14", runId: "run-14", state: "done", summary: "## 三家定价对比\n\n| 产品 | 基础版 | 专业版 |\n|---|---|---|\n| A | ¥29 | ¥99 |\n| B | ¥39 | ¥129 |", createdAt: iso(26 * 60 * MIN), lastActiveAt: iso(25 * 60 * MIN), archived: false, orders: 2 },
    { id: 15, title: "导出上月账单", sessionId: "s-15", runId: "run-15", state: "failed", summary: "网银要先登录", createdAt: iso(4 * 24 * 60 * MIN), lastActiveAt: iso(4 * 24 * 60 * MIN), archived: false, orders: 1 },
    { id: 16, title: "下周会议定在哪天", sessionId: "s-16", runId: "run-16", state: "needs-you", summary: "周二和周四都有空，选哪天？", createdAt: iso(9 * 24 * 60 * MIN), lastActiveAt: iso(9 * 24 * 60 * MIN), archived: false, orders: 1 },
    { id: 17, title: "参考文献排版", sessionId: "s-17", runId: "run-17", state: "done", summary: "排好了，按 GB/T 7714 格式。", createdAt: iso(40 * 24 * 60 * MIN), lastActiveAt: iso(40 * 24 * 60 * MIN), archived: false, orders: 1 },
  ];
  const said: Record<number, string> = {
    11: "把这周的周报发给项目组的三个人",
    12: "查一下下周五去杭州的高铁，列个表",
    13: "把桌面上的截图整理到一个文件夹",
    14: "把这三家的定价做个对比",
    15: "把上个月的银行账单导出来",
    16: "帮我约下周的会",
    17: "把这篇论文的参考文献排成国标格式",
  };
  const result: Record<string, string> = {
    "s-11": "周报写好了，要发给项目组的 3 个人：陈璐、王浩、李想。\n\n**主题**　第 48 周周报\n\n> 各位好，这周的进展和下周安排如下……\n\n〔状态: needs-you〕",
    "s-13": "整理好了：桌面上的 24 张截图都在「截图 11 月」文件夹里。\n\n- 按日期命名\n- 重复的 3 张放进了「重复」子文件夹\n\n〔状态: done〕",
    "s-14":
      "## 下周五 上海 → 杭州 高铁\n\n12 月 4 日 周五 · 共 3 趟适合上午出发\n\n| 车次 | 出发 | 到达 | 历时 | 二等座 |\n|---|---|---|---|--:|\n| G7501 | 07:02 | 07:51 | 49 分 | ¥73 |\n| **G7307** | 07:35 | 08:20 | 45 分 | ¥73 |\n| G1653 | 08:14 | 09:07 | 53 分 | ¥73 |\n\n车次和票价来自 [12306](https://www.12306.cn)，买票前以 12306 为准。<script>alert(1)</script> ![x](https://example.com/x.png)\n\n〔状态: done〕",
    "s-15": "网银要先登录，我进不去。\n\n〔状态: failed〕",
    "s-16": "周二和周四都有空，选哪天？\n\n〔状态: needs-you〕",
    "s-17": "排好了，按 GB/T 7714 格式。",
  };
  const runEvents: Record<string, unknown[]> = {
    "run-11": [{ type: "approval_request", id: "req-1", tool: "Bash", title: "要发给 3 个人，确认吗？", detail: "这一步发出去就撤不回，所以先问你。" }],
    "run-16": [{ type: "approval_request", id: "req-2", tool: "AskUserQuestion", title: "", detail: "", questions: [{ id: "q1", header: "日期", question: "会议定在哪天？", multiSelect: false, options: [{ label: "周二", description: "下午 3 点" }, { label: "周四", description: "上午 10 点" }] }] }],
  };
  // Several turns, every kind of tool call, two delegations (one working), a question without an
  // approval (18), a failed order that never started (15).
  topics.push({ id: 18, title: "订杭州的酒店", sessionId: "s-18", runId: "run-18", state: "needs-you", summary: "滨江有两家离客户公司近：一家 ¥520，一家 ¥680。要哪家？\n\n〔状态: needs-you〕", createdAt: iso(70 * MIN), lastActiveAt: iso(60 * MIN), archived: false, orders: 1 });
  said[18] = "下周五在杭州住一晚，离客户公司近一点";
  topics.push({ id: 19, title: "把会议录音转成文字", sessionId: null, runId: null, state: "failed", summary: "The Director's turn did not start: no runtime is configured", createdAt: iso(12 * 24 * 60 * MIN), lastActiveAt: iso(12 * 24 * 60 * MIN), archived: false, orders: 1 });
  said[19] = "把昨天的会议录音转成文字";
  result["s-18"] = topics.find((x) => x.id === 18)!.summary;
  const t = (ago: number) => iso(ago);
  const ms = (ago: number) => now - ago;
  const tool = (name: string, input: string, failed = false) => ({ kind: "tool", name, input, output: "", failed });
  const text = (x: string) => ({ kind: "text", text: x });
  const threads: Record<number, { orders: Record<string, unknown>[]; delegations: Record<string, unknown>[]; messages?: unknown[]; runs: Record<string, unknown>[] }> = {
    12: {
      orders: [
        { id: 120, text: "准备周五去杭州出差：查票、订酒店、把行程发我", via: "voice", createdAt: t(9 * MIN), runId: "run-12a", waiting: false },
        { id: 121, text: "酒店要能开发票", via: "type", createdAt: t(3 * MIN), runId: "run-12", waiting: false, image: { mime: "image/png", bytes: 120, url: "/api/orders/121/image" } },
      ],
      delegations: [
        { id: 31, label: "Delegation #31", to: { agent: "space/engineer", role: "engineer", title: "Engineer", machine: "", session: "e-1", runId: "e-run-1" }, state: "done", permission: "edit", createdAt: t(8 * MIN), endedAt: t(6 * MIN), notes: [{ seq: 1, at: t(8 * MIN), kind: "brief", text: "Goal: 查周五上海到杭州的高铁\nWhere: 12306\nDone when: 列出三趟" }, { seq: 2, at: t(6 * MIN), kind: "result", text: "去程 G7307 07:35 → 08:20 杭州东，回程 G7368 18:12 出发，都有票。\n〔状态: done〕" }], asking: [] },
        { id: 32, label: "Delegation #32", to: { agent: "space/designer", role: "designer", title: "Designer", machine: "", session: "d-1", runId: "d-run-1" }, state: "running", permission: "edit", createdAt: t(2 * MIN), endedAt: null, notes: [{ seq: 1, at: t(2 * MIN), kind: "brief", text: "Goal: 在滨江找两家能开发票的酒店\nWhere: ~/Documents/出差/杭州\nDo not touch: 预算表" }], asking: [] },
      ],
      messages: [
        { role: "user", text: "〔Order #120 · spoken · x〕\n准备周五去杭州出差：查票、订酒店、把行程发我" },
        { role: "ai", text: "", steps: [text("口谕：准备周五去杭州出差"), tool("Read", "/Users/me/Documents/出差预算.xlsx"), tool("Read", "/Users/me/Documents/出差预算.xlsx"), tool("Edit", "/Users/me/Documents/行程-周五.docx"), tool("WebSearch", "杭州 滨江 酒店"), tool("WebFetch", "https://www.12306.cn/index/"), tool("Bash", "ls ~/Documents"), tool("Bash", "date"), tool("Bash", "curl -s http://127.0.0.1:8700/api/call/calendar/today"), tool("Bash", "space delegate start engineer --brief x"), tool("TodoWrite", "[]"), tool("Glob", "**/*.md"), text("周五下午 **3** 点在滨江见客户。查票交给工程师去做，回来后写进行程单。\n〔状态: working〕")] },
        { role: "user", text: "〔Delegation #31 · engineer · done〕\n去程 G7307 …" },
        { role: "ai", text: "", steps: [tool("Edit", "/Users/me/Documents/行程-周五.docx"), text("票的事定了：G7307 去，G7368 回。")] },
        { role: "user", text: "〔Order #121 · typed · x · screenshot attached〕\n酒店要能开发票" },
        { role: "ai", text: "", steps: [tool("Bash", "space delegate start designer --brief y"), text("好，酒店交给设计师去找能开发票的。")] },
      ],
      runs: [
        { id: "run-12a", sid: "s-12", status: "done", trigger: "user", startedAt: ms(9 * MIN - 2000), finishedAt: ms(9 * MIN - 162_000), message: "〔Order #120 · spoken〕" },
        { id: "run-12b", sid: "s-12", status: "done", trigger: "delegation", startedAt: ms(6 * MIN - 1000), finishedAt: ms(6 * MIN - 31_000), message: "〔Delegation #31 · engineer · done〕\n…" },
        { id: "run-12", sid: "s-12", status: "running", trigger: "user", startedAt: ms(3 * MIN - 1000), finishedAt: null, message: "〔Order #121 · typed〕" },
      ],
    },
    14: {
      orders: [
        { id: 140, text: "把这三家的定价做个对比", via: "type", createdAt: t(26 * 60 * MIN), runId: "run-14a", waiting: false },
        { id: 141, text: "再查一下下周五去杭州的高铁，列个表", via: "voice", createdAt: t(25 * 60 * MIN + 5 * MIN), runId: "run-14", waiting: false },
      ],
      delegations: [],
      runs: [
        { id: "run-14a", sid: "s-14", status: "done", trigger: "user", startedAt: ms(26 * 60 * MIN - 1000), finishedAt: ms(26 * 60 * MIN - 48_000), message: "〔Order #140 · typed〕" },
        { id: "run-14", sid: "s-14", status: "done", trigger: "user", startedAt: ms(25 * 60 * MIN + 5 * MIN - 1000), finishedAt: ms(25 * 60 * MIN + 5 * MIN - 73_000), message: "〔Order #141 · spoken〕" },
      ],
      messages: [
        { role: "user", text: "〔Order #140 · typed · x〕\n把这三家的定价做个对比" },
        { role: "ai", text: "", steps: [tool("WebFetch", "https://a.example.com/pricing"), tool("WebFetch", "https://b.example.com/pricing"), text("| 产品 | 基础版 | 专业版 |\n|---|---|---|\n| A | ¥29 | ¥99 |\n| B | ¥39 | ¥129 |\n\n〔状态: done〕")] },
        { role: "user", text: "〔Order #141 · spoken · x〕\n再查一下下周五去杭州的高铁，列个表" },
        { role: "ai", text: "", steps: [tool("WebSearch", "上海 杭州 高铁 周五"), tool("Write", "/Users/me/Desktop/高铁.md"), text(result["s-14"]!)] },
      ],
    },
  };
  return { topics, said, result, runEvents, threads };
}

/** A small PNG, the screenshot of an order (a schematic window). */
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAIAAACO1KzYAAAA/UlEQVR42u3bsQmAMBBA0QzkCAHdxe1SOYZdFsgcsbW1s1DQHA/+Asmr7uBS74cCl3wBYAEWYAEWYAEWYMACrFDAOS96EmDAgAEDBgwYMGDAAizAgAEDBgzYLtouWoAFWIAFWIAFWIABXypl01cBBgwYMGDAigssY5IAC7AAC7AAAzYHvzmPAgYMGDBgwIABy5gkwAIswAIswIAFWIAFWD8Fntc6SrdvmfYWI8CAAQMGDBgwYMCAAQMGDBgwYMCAAQMGDBgwYMCAAQMGDBgwYMCAAQMGDBgwYMCAAQMGDBgwYMCAAQMGDBgwYPfB7oMFWIAFWIAFWIABC7BG7QRh7SdjCdBWvgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

/** The Space's team answer (src/space/agents/team-api.ts): the members, the model options, the permission levels. */
function teamFixture() {
  const options = ["claude", "codex"].flatMap((runtime) =>
    ["basic", "junior", "intermediate", "advanced"].map((tier) => ({ value: `${runtime}/${tier}`, runtime, tier, model: runtime === "claude" ? { basic: "haiku", junior: "sonnet", intermediate: "opus", advanced: "fable" }[tier]! : { basic: "gpt-5.5-mini", junior: "gpt-5.5", intermediate: "gpt-5.5", advanced: "gpt-5.5-pro" }[tier]!, ...(runtime === "codex" && tier === "advanced" ? { unavailable: "not signed in" } : {}) })),
  );
  return {
    members: [
      { role: "director", title: "Director", i18n: { zh: { title: "总管" } }, agent: "space/director", model: "claude/advanced", permission: "edit" },
      { role: "engineer", title: "Engineer", i18n: { zh: { title: "工程师" } }, agent: "space/engineer", model: null, permission: "edit" },
      { role: "designer", title: "Designer", i18n: { zh: { title: "设计师" } }, agent: "space/designer", model: null, permission: "ask" },
    ],
    options,
    permissions: ["ask", "edit", "full"],
  };
}

/** The probe page an app view loads (see the file's comment). */
export function probePage(title: string, extra = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body style="font:15px/1.5 system-ui;padding:28px;color:#222;background:#f6f3ea">
<h1 style="margin:0 0 12px">${title}</h1>
<p><a id="same" href="page2">Same-origin page</a> · <a id="external" href="https://example.com/outside">An external site</a> · <a id="blank" target="_blank" href="https://example.com/blank">target=_blank</a></p>
<pre id="log" style="background:#fff;padding:12px;border-radius:8px"></pre>
<script>
const log = (s) => { document.getElementById("log").textContent += s + "\\n"; };
log("bridge " + typeof window.space + ", require " + typeof require + ", process " + typeof process);
fetch("/apps/notes/probe?kind=fetch").then((r) => r.text()).then((t) => log("fetch " + t), (e) => log("fetch failed " + e));
const es = new EventSource("/apps/notes/sse"); es.onmessage = (e) => { log("sse " + e.data); es.close(); };
const ws = new WebSocket("ws://" + location.host + "/apps/notes/ws?kind=ws"); ws.onmessage = (e) => { log("ws " + e.data); ws.close(); };
${extra}
</script></body></html>`;
}

export function startFakeSpace(opts: { port?: number; mode?: FakeMode; now?: () => number; speech?: FakeSpeech; framesPerPartial?: number; loadingMs?: number; ordersStatus?: number; extraApps?: Record<string, unknown>[]; gatewayUrl?: string; requireAuth?: string } = {}): FakeSpace {
  const mode = opts.mode ?? "full";
  const speech = opts.speech ?? "live";
  const live: FakeSpace["live"] = [];
  let ordersFail = opts.ordersStatus ?? 0;
  const now = opts.now ?? Date.now;
  const calls: FakeSpace["calls"] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fx = fixtures(now());
  let topics = mode === "full" ? fx.topics : [];
  const resolved = new Set<string>();
  const tasks = mode === "full" ? taskFixtures(now()) : [];
  // An app's own server on this machine, reached publicly through a tunnel hostname.
  const usage = mode === "full" ? Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response(`<!doctype html><meta charset="utf-8"><title>AI Usage</title><body style="font:15px system-ui;padding:28px"><h1>AI 用量 · local</h1><p>${new URL(req.url).search}</p>`, { headers: { "content-type": "text/html; charset=utf-8" } }) }) : null;
  const usageApp = usage ? [{ id: "ai-usage", name: "ai-usage", title: "AI Usage", i18n: { zh: { title: "AI 用量" } }, icon: "/api/apps/ai-usage/icon", url: "https://usage.example.invalid/?lang={lang}&accent={accent}", service: { port: usage.port, health: "ok" }, hidden: false }] : [];
  const apps = mode === "full" ? [...appFixtures(), ...usageApp, ...(opts.extraApps ?? [])] : [];
  const hits: FakeSpace["hits"] = [];
  const created = new Map<string, { id: number; label: string; topic: number }>();
  let nextOrder = 900;
  const team = teamFixture();

  type LiveData = { i: number; lang: "zh" | "en"; frames: number; seg: number; text: string; ready: boolean; probe?: string };
  const server = Bun.serve<LiveData, never>({
    port: opts.port ?? 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname;
      if ((path === "/api/voice/realtime" || path === "/api/speech/live") && mode === "full") {
        if (speech !== "live") return json({ ok: false, error: "not found" }, 404);
        // As the Space's sameOrigin: an Origin, when sent, must name this host.
        const origin = req.headers.get("origin");
        if (origin && new URL(origin).host !== req.headers.get("host")) return json({ ok: false, error: "forbidden" }, 403);
        live.push({ start: null, audioBytes: 0, stopped: false, cancelled: false, origin, auth: req.headers.get("authorization") });
        if (srv.upgrade(req, { data: { i: live.length - 1, lang: "zh", frames: 0, seg: 0, text: "", ready: false } })) return undefined;
        return json({ ok: false, error: "upgrade failed" }, 400);
      }
      if (mode === "full" && (path.startsWith("/apps/") || path.startsWith("/_space/"))) {
        const auth = req.headers.get("authorization");
        const kind = url.searchParams.get("kind") ?? (req.headers.get("upgrade") ? "ws" : (req.headers.get("sec-fetch-dest") ?? ""));
        hits.push({ method: req.method, path, kind, auth });
        const signed = !opts.requireAuth || auth === `Bearer ${opts.requireAuth}`;
        if (!signed) {
          if (req.method === "GET" && req.headers.get("sec-fetch-mode") === "navigate") return new Response(null, { status: 302, headers: { location: `/?next=${encodeURIComponent(path)}` } });
          return json({ ok: false, error: "sign-in required", auth: "signed-out" }, 401);
        }
        const yes = `auth=${auth ? "yes" : "no"}`;
        if (path === "/apps/notes/ws") {
          if (srv.upgrade(req, { data: { i: -1, lang: "zh", frames: 0, seg: 0, text: "", ready: false, probe: yes } })) return undefined;
          return json({ ok: false, error: "upgrade failed" }, 400);
        }
        if (path === "/apps/notes/slow") return new Promise<Response>((res) => setTimeout(() => res(new Response(probePage("Slow"), { headers: { "content-type": "text/html; charset=utf-8" } })), 4000));
        if (path === "/apps/notes/probe") return new Response(yes, { headers: { "content-type": "text/plain" } });
        if (path === "/apps/notes/sse") return new Response(`data: ${yes}\n\n`, { headers: { "content-type": "text/event-stream" } });
        if (path === "/apps/notes/" || path === "/apps/notes/page2") return new Response(probePage(path.endsWith("page2") ? "Notes, page 2" : "Notes"), { headers: { "content-type": "text/html; charset=utf-8" } });
        if (path === "/_space/apps/gw" && opts.gatewayUrl) return new Response(null, { status: 303, headers: { location: opts.gatewayUrl } });
        return new Response("not found", { status: 404 });
      }
      if (path === "/" && url.searchParams.has("next")) return new Response("<!doctype html><title>Sign in</title><p>Sign in", { headers: { "content-type": "text/html" } });
      const isJson = (req.headers.get("content-type") ?? "").includes("json");
      const body = req.method === "GET" ? undefined : isJson ? await req.json().catch(() => undefined) : undefined;
      if (req.method !== "GET") calls.push({ method: req.method, path, body, auth: req.headers.get("authorization"), origin: req.headers.get("origin") });
      if (mode === "not-a-space") return new Response("<html>hello</html>", { headers: { "content-type": "text/html" } });
      if (path === "/api/space") return json({ product: "ai-space", api: 1, version: "0.0.0-fake" });
      if (mode === "signin") return json({ ok: false, error: "sign-in required", auth: "signed-out" }, 401);
      if (mode === "unsupported") return json({ ok: false, error: "not found" }, 404);
      if (mode === "error") return json({ ok: false, error: "database is locked" }, 500);

      if (path === "/api/voice") return json({ ok: true, transcribe: speech !== "none" });
      if (path === "/api/voice/transcribe" && req.method === "POST") {
        if (speech === "none") return json({ ok: false, error: "no speech provider", code: "no_provider" }, 503);
        const form = await req.formData().catch(() => null);
        const file = form?.get("file");
        const lang = form?.get("language") === "en" ? "en" : "zh";
        const size = file instanceof Blob ? file.size : 0;
        calls[calls.length - 1]!.body = { file: size, language: lang };
        return json({ ok: true, text: size > 44 + 3200 ? FAKE_HEARD[lang].join("") : "" });
      }
      if (path === "/api/orders" && req.method === "POST") {
        if (ordersFail) {
          const status = ordersFail;
          ordersFail = 0;
          return json({ ok: false, error: status === 404 ? "not found" : "database is locked" }, status);
        }
        const b = (body ?? {}) as { text?: unknown; id?: unknown; via?: unknown; topic?: unknown };
        if (typeof b.text !== "string" || !b.text.trim() || typeof b.id !== "string") return json({ ok: false, error: "text and id required" }, 400);
        const first = created.get(b.id);
        if (first) return json({ ok: true, order: { id: first.id, topic: first.topic }, created: false, url: `/orders/${first.topic}`, label: first.label });
        let topicId: number;
        if (typeof b.topic === "number") {
          const tp = topics.find((x) => x.id === b.topic);
          if (!tp) return json({ ok: false, error: `unknown topic ${b.topic}` }, 404);
          tp.state = "working";
          tp.lastActiveAt = new Date(now()).toISOString();
          topicId = tp.id;
        } else {
          topicId = Math.max(100, ...topics.map((x) => x.id)) + 1;
          const iso = new Date(now()).toISOString();
          topics = [{ id: topicId, title: b.text.slice(0, 24), sessionId: `s-${topicId}`, runId: `run-${topicId}`, state: "working", summary: "", createdAt: iso, lastActiveAt: iso, archived: false, orders: 1 }, ...topics];
          fx.said[topicId] = b.text;
        }
        const order = { id: nextOrder++, label: `Order #${nextOrder - 1}`, topic: topicId };
        created.set(b.id, order);
        return json({ ok: true, order: { id: order.id, topic: topicId }, created: true, url: `/orders/${topicId}`, label: order.label });
      }
      if (path === "/api/tasks" && req.method === "GET") return json({ ok: true, tasks });
      let tm = /^\/api\/tasks\/([^/]+)$/.exec(path);
      if (tm && req.method === "PATCH") {
        const task = tasks.find((x) => x.id === decodeURIComponent(tm![1]!));
        if (!task) return json({ ok: false, error: "unknown task" }, 404);
        if (typeof (body as { enabled?: unknown })?.enabled !== "boolean") return json({ ok: false, error: "enabled must be a boolean" }, 400);
        task.enabled = (body as { enabled: boolean }).enabled;
        return json({ ok: true, task });
      }
      if ((tm = /^\/api\/tasks\/([^/]+)\/runs$/.exec(path))) return json({ ok: true, runs: [] });
      if (path === "/api/apps") return json({ ok: true, apps, builtins: [] });
      if ((tm = /^\/api\/apps\/([\w-]+)\/icon$/.exec(path))) return new Response(APP_ICON, { headers: { "content-type": "image/svg+xml" } });
      if (path === "/api/orders" && req.method === "GET") return json({ ok: true, topics, sorting: 0, settings: { topicDays: 3, notify: "default" }, channels: [], full: false });
      let m = /^\/api\/orders\/topics\/(\d+)$/.exec(path);
      if (m) {
        const tp = topics.find((x) => x.id === Number(m![1]));
        if (!tp) return json({ ok: false, error: `unknown topic ${m[1]}` }, 404);
        if (req.method === "PATCH") {
          Object.assign(tp, body as object);
          topics = topics.filter((x) => !x.archived);
          return json({ ok: true, topic: tp });
        }
        const th = fx.threads[tp.id];
        if (th) return json({ ok: true, topic: tp, orders: th.orders.map((o) => ({ label: `Order #${o.id}`, topic: tp.id, routedBy: "model", ...o })), delegations: th.delegations });
        return json({ ok: true, topic: tp, orders: [{ id: tp.id * 10, label: `Order #${tp.id * 10}`, topic: tp.id, text: fx.said[tp.id] ?? "", via: "voice", createdAt: tp.createdAt, runId: tp.runId, routedBy: "model", waiting: !tp.runId }], delegations: [] });
      }
      if ((m = /^\/api\/orders\/(\d+)\/resend$/.exec(path)) && req.method === "POST") return json({ ok: true });
      if ((m = /^\/api\/orders\/(\d+)$/.exec(path)) && req.method === "DELETE") return json({ ok: true });
      if ((m = /^\/api\/orders\/(\d+)\/image$/.exec(path))) return new Response(PNG, { headers: { "content-type": "image/png" } });
      if (path === "/api/team" && req.method === "GET") return json({ ok: true, ...team });
      if (path === "/api/team" && req.method === "PUT") {
        const d = ((body as { members?: Record<string, unknown>[] })?.members ?? []).find((x) => x.role === "director");
        const me = team.members[0]!;
        if (!d) return json({ ok: false, error: "members required" }, 400);
        if ("permission" in d) {
          if (!team.permissions.includes(d.permission as string)) return json({ ok: false, error: "bad permission" }, 400);
          me.permission = d.permission as string;
        }
        if ("model" in d) {
          if (d.model !== null && !team.options.some((o) => o.value === d.model)) return json({ ok: false, error: "bad model" }, 400);
          me.model = d.model as string;
        }
        return json({ ok: true, ...team });
      }
      if (path === "/api/agents/space/director/runs" && req.method === "GET") {
        const runs = [...Object.values(fx.threads).flatMap((x) => x.runs), ...topics.filter((x) => !fx.threads[x.id] && x.runId).map((x) => ({ id: x.runId, sid: x.sessionId, status: x.state === "working" ? "running" : x.state === "failed" ? "error" : "done", trigger: "user", startedAt: Date.parse(x.createdAt) + 1000, finishedAt: x.state === "working" ? null : Date.parse(x.createdAt) + 61_000, message: `〔Order #${x.id * 10} · spoken〕` }))];
        return json({ ok: true, runs });
      }
      if ((m = /^\/api\/agents\/space\/director\/runs\/([\w-]+)\/stop$/.exec(path)) && req.method === "POST") return json({ ok: true });
      if ((m = /^\/api\/delegations\/(\d+)\/stop$/.exec(path)) && req.method === "POST") return json({ ok: true });
      if ((m = /^\/api\/agents\/space\/director\/sessions\/([\w-]+)$/.exec(path))) {
        const th = Object.entries(fx.threads).find(([id]) => topics.find((x) => x.id === Number(id))?.sessionId === m![1]);
        if (th?.[1].messages) return json({ ok: true, messages: th[1].messages });
        const text = fx.result[m[1]!];
        if (!text) return json({ ok: false, error: "transcript not found" }, 404);
        const tid = topics.find((x) => x.sessionId === m![1])?.id ?? 0;
        return json({ ok: true, messages: [{ role: "user", text: `〔Order #${tid * 10} · spoken · x〕\n…` }, { role: "ai", text, steps: [{ kind: "text", text: "先看一下。" }, { kind: "tool", name: "Bash", input: "ls", output: "" }, { kind: "text", text }] }] });
      }
      if ((m = /^\/api\/agents\/space\/director\/runs\/([\w-]+)\/approvals\/([\w-]+)$/.exec(path)) && req.method === "POST") {
        resolved.add(m[2]!);
        return json({ ok: true });
      }
      if ((m = /^\/api\/agents\/space\/director\/runs\/([\w-]+)\/events$/.exec(path))) {
        const live12 = m[1] === "run-12" ? [{ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "space delegate start designer" } }] } }, { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/Users/me/Documents/杭州/酒店候选.md" } }] } }] : [];
        const events = [...live12, ...(fx.runEvents[m[1]!] ?? []).filter((e) => !resolved.has((e as { id: string }).id))];
        const running = events.length > 0;
        const lines = events.map((e, i) => `id: ${i + 1}\ndata: ${JSON.stringify(e)}\n\n`).join("");
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(lines));
            if (!running) {
              c.enqueue(new TextEncoder().encode(`id: 99\ndata: {"type":"done"}\n\n`));
              c.close();
            }
            // A running run's stream stays open, as the Space's does.
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      if (path === "/api/agents/watch") return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(": watching\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
      return json({ ok: false, error: "not found" }, 404);
    },
    websocket: {
      open(ws) {
        if (ws.data.probe) ws.send(ws.data.probe);
      },
      message(ws, msg) {
        const d = ws.data;
        if (d.probe) return;
        const rec = live[d.i]!;
        const heard = FAKE_HEARD[d.lang];
        if (typeof msg === "string") {
          const m = JSON.parse(msg) as { type?: string; language?: string };
          if (m.type === "start") {
            rec.start = m;
            d.lang = m.language === "en" ? "en" : "zh";
            ws.send(JSON.stringify({ type: "loading" }));
            setTimeout(() => {
              d.ready = true;
              ws.send(JSON.stringify({ type: "ready" }));
            }, opts.loadingMs ?? 30);
          } else if (m.type === "stop") {
            rec.stopped = true;
            // The open segment is final, then done.
            if (d.text) ws.send(JSON.stringify({ type: "final", segment_id: d.seg, text: d.text }));
            ws.send(JSON.stringify({ type: "done" }));
            ws.close(1000);
          } else if (m.type === "cancel") {
            rec.cancelled = true;
            ws.close(1000);
          }
          return;
        }
        rec.audioBytes += (msg as Uint8Array).byteLength;
        d.frames++;
        if (d.frames % (opts.framesPerPartial ?? 5) === 0 && d.seg < heard.length) {
          d.text = heard[d.seg]!;
          ws.send(JSON.stringify({ type: "partial", segment_id: d.seg, text: d.text }));
          // Every other partial closes its segment.
          if (d.frames % ((opts.framesPerPartial ?? 5) * 2) === 0) {
            ws.send(JSON.stringify({ type: "final", segment_id: d.seg, text: d.text }));
            d.seg++;
            d.text = "";
          }
        }
      },
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, port: server.port!, calls, hits, live, stop: () => {
      server.stop(true);
      usage?.stop(true);
    } };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const s = startFakeSpace({ port: Number(arg("port") ?? 8790), mode: (arg("mode") as FakeMode) ?? "full", speech: (arg("speech") as FakeSpeech) ?? "live" });
  console.log(`fake Space (${arg("mode") ?? "full"}, speech ${arg("speech") ?? "live"}) at ${s.url}`);
}
