/**
 * A stand-in Space for screenshots and tests: the routes the client reads, answered from fixtures.
 *
 *   bun desktop/electron/dev/fake-space.ts [--port 8790] [--mode full|empty|signin|unsupported|error|not-a-space]
 *   AI_SPACE_URL=http://127.0.0.1:8790 bun run electron:dev
 *
 * `full` has a thing in every state: needs-you with an approval (and one with a question to pick),
 * working, done (with a Markdown result), failed. Writes are recorded in `calls` and change
 * nothing real; this never talks to a real Space.
 */
const MIN = 60_000;

export type FakeMode = "full" | "empty" | "signin" | "unsupported" | "error" | "not-a-space";

export type FakeSpace = { url: string; port: number; calls: { method: string; path: string; body: unknown; auth: string | null; origin: string | null }[]; stop: () => void };

function fixtures(now: number) {
  const iso = (ago: number) => new Date(now - ago).toISOString();
  const topics = [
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
  return { topics, said, result, runEvents };
}

export function startFakeSpace(opts: { port?: number; mode?: FakeMode; now?: () => number } = {}): FakeSpace {
  const mode = opts.mode ?? "full";
  const now = opts.now ?? Date.now;
  const calls: FakeSpace["calls"] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fx = fixtures(now());
  let topics = mode === "full" ? fx.topics : [];
  const resolved = new Set<string>();

  const server = Bun.serve({
    port: opts.port ?? 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
      if (req.method !== "GET") calls.push({ method: req.method, path, body, auth: req.headers.get("authorization"), origin: req.headers.get("origin") });
      if (mode === "not-a-space") return new Response("<html>hello</html>", { headers: { "content-type": "text/html" } });
      if (path === "/api/space") return json({ product: "ai-space", api: 1, version: "0.0.0-fake" });
      if (mode === "signin") return json({ ok: false, error: "sign-in required", auth: "signed-out" }, 401);
      if (mode === "unsupported") return json({ ok: false, error: "not found" }, 404);
      if (mode === "error") return json({ ok: false, error: "database is locked" }, 500);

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
        return json({ ok: true, topic: tp, orders: [{ id: tp.id * 10, label: `Order #${tp.id * 10}`, topic: tp.id, text: fx.said[tp.id] ?? "", via: "voice", createdAt: tp.createdAt, runId: tp.runId, routedBy: "model", waiting: tp.state === "failed" }], delegations: [] });
      }
      if ((m = /^\/api\/orders\/(\d+)\/resend$/.exec(path)) && req.method === "POST") return json({ ok: true });
      if ((m = /^\/api\/orders\/(\d+)$/.exec(path)) && req.method === "DELETE") return json({ ok: true });
      if ((m = /^\/api\/agents\/space\/director\/sessions\/([\w-]+)$/.exec(path))) {
        const text = fx.result[m[1]!];
        if (!text) return json({ ok: false, error: "transcript not found" }, 404);
        return json({ ok: true, messages: [{ role: "user", text: "〔Order #1 · spoken〕\n…" }, { role: "ai", text, steps: [{ kind: "text", text: "先看一下。" }, { kind: "tool", name: "Bash", input: "ls", output: "" }, { kind: "text", text }] }] });
      }
      if ((m = /^\/api\/agents\/space\/director\/runs\/([\w-]+)\/approvals\/([\w-]+)$/.exec(path)) && req.method === "POST") {
        resolved.add(m[2]!);
        return json({ ok: true });
      }
      if ((m = /^\/api\/agents\/space\/director\/runs\/([\w-]+)\/events$/.exec(path))) {
        const events = (fx.runEvents[m[1]!] ?? []).filter((e) => !resolved.has((e as { id: string }).id));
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
  });
  return { url: `http://127.0.0.1:${server.port}`, port: server.port!, calls, stop: () => server.stop(true) };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const s = startFakeSpace({ port: Number(arg("port") ?? 8790), mode: (arg("mode") as FakeMode) ?? "full" });
  console.log(`fake Space (${arg("mode") ?? "full"}) at ${s.url}`);
}
