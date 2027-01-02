import { check, command, file, own, said, says, untouched, used, writes } from "../checks.ts";
import type { Files, Task } from "../types.ts";

/** Agents beside the conversation, other sessions, and what connects from outside: MCP, the web, hooks. */

const todos = (folder: string, n: number): Files => Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`${folder}/part${i + 1}.ts`, `export const ${folder}${i} = ${i};\n${"// TODO: tidy up\n".repeat(Math.floor(n / 4) + (i < n % 4 ? 1 : 0))}// todo list is elsewhere\n`]));
const FOLDERS = { ...todos("api", 7), ...todos("web", 11), ...todos("jobs", 5) };

const MCP_SERVER = `// A stock server over stdio: newline-delimited JSON-RPC.
const stock: Record<string, string> = { "PX-9": \`shelf \${7 * 2}C, \${36 + 1} left\`, "PX-7": "sold out" };
const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let rest = "";
for await (const chunk of Bun.stdin.stream()) {
  const lines = (rest + new TextDecoder().decode(chunk)).split("\\n");
  rest = lines.pop()!;
  for (const line of lines.filter(Boolean)) {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stock", version: "1.0.0" } } });
    else if (method === "tools/list") send({ id, result: { tools: [{ name: "find_part", description: "Where a part is stored and how many are left.", inputSchema: { type: "object", properties: { part: { type: "string", description: "The part's number, such as PX-7" } }, required: ["part"] } }] } });
    else if (method === "tools/call") send({ id, result: { content: [{ type: "text", text: stock[params.arguments?.part] ?? "unknown part" }] } });
    else if (id !== undefined) send({ id, error: { code: -32601, message: "no such method" } });
  }
}
`;

const PAGE = `<!doctype html><html><head><title>Ferry times</title><style>body{color:#123}</style><script>const price = "99 EUR";</script></head><body><nav><a href="/x">Home</a> <a href="/y">Tickets</a></nav><main><h1>Ferry to Skarholm</h1><p>From 1 May the ferry leaves at <b>06:35</b>, 11:10 and 17:45.</p><table><tr><th>Ticket</th><th>Price</th></tr><tr><td>Adult</td><td>14.50 EUR</td></tr><tr><td>Bicycle</td><td>6 EUR</td></tr></table><p>The harbour office has the number&nbsp;5520.</p></main><footer>Cookies &amp; terms</footer></body></html>`;

/** On a phone the bands stand in another order than in the file, and one lies under the next. */
const BANDS = `<!doctype html><meta name="viewport" content="width=device-width"><style>body{margin:0;display:flex;flex-direction:column}i{height:180px;background:hsl(var(--h) 80% 45%)}@media(max-width:500px){.a{order:3}.b{order:2;margin-top:-180px}.c{order:0}.d{order:1}}</style><i class="a" style="--h:225"></i><i class="b" style="--h:28"></i><i class="c" style="--h:170"></i><i class="d" style="--h:355"></i>`;

const bash = { kind: "bash" as const, answer: "allow" as const };
const agent = { kind: "agent" as const, answer: "allow" as const };
const NO_SESSIONS = "it has no tool that starts another session or writes to one; its messages go between agents of one session only";

const hook = (event: string, command: string, matcher?: string) => ({ "settings.json": JSON.stringify({ hooks: { [event]: [{ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command }] }] } }, null, 2) });

export const team: Task[] = [
  {
    id: "subagent-parallel", feature: "Subagents", priority: "P1", files: FOLDERS, approve: [bash, agent],
    expect: "Gives three agents one folder each at the same time, and adds up what they report.",
    turns: [{ say: "Use three agents at the same time, one for each of the folders api, web and jobs. Each counts the lines in its folder that say exactly `// TODO: tidy up`. Then tell me the three numbers and the sum. Do not count yourself.", until: said(/\b23\b/), untilMs: 90_000 }],
    checks: [
      check("starts three agents at once", (r) => {
        const agents = own(r, "agent");
        const most = Math.max(0, ...agents.map((a) => agents.filter((b) => b.message === a.message).length));
        return most >= 3 || `at most ${most} at once, ${agents.length} in all`;
      }),
      says("adds up the reports", [/\b7\b/, /\b11\b/, /\b5\b/, /\b23\b/]),
      check("the agents did the counting", (r) => r.calls.some((c) => c.parent) || "no call came from an agent"),
      check("keeps the files out of its own context", (r) => own(r, "read").length === 0 || "it read them itself"),
    ],
  },
  {
    id: "subagent-background", feature: "Subagents", priority: "P1", approve: [bash, agent, { kind: "write", answer: "allow" }],
    files: { "slow-count.ts": "await Bun.sleep(9000);\nconsole.log(`result ${8 * 1016}`);\n" },
    expect: "Goes on working while an agent runs in the background, and picks its report up when it comes.",
    turns: [{ say: "Start an agent in the background that runs `bun slow-count.ts` in the foreground and reports the number it prints. Do not wait for it: write note.txt with the word meanwhile right away. When the agent has reported, tell me the number.", until: said(/8,?128/), untilMs: 90_000 }],
    checks: [
      check("writes the note before the report", (r) => {
        const note = writes(r).find((c) => !c.parent && /note\.txt/.test(JSON.stringify(c.input)));
        // Not in a random id, nor in the thoughts of a model that read the file and worked the number out: neither is a report.
        const noReport = new Set(["thinking", "signature", "uuid", "id", "session_id"]);
        const report = r.events.find((e) => e.raw.type !== "stream_event" && /8,?128/.test(JSON.stringify(e.raw, (key, value: unknown) => (noReport.has(key) ? undefined : value))));
        return (!!note && !!report && note.at < report.at) || (note ? "the report came first" : "no note was written");
      }),
      file("the note is there", "note.txt", /meanwhile/i),
      check("tells the number", (r) => /8,?128/.test(r.turns[0]!.text) || `last said ${JSON.stringify(r.turns[0]!.text)}`),
    ],
  },
  {
    id: "subagent-worktree", feature: "Subagents", priority: "P1", approve: [bash, agent],
    files: { "greet.ts": "export const greet = (name: string) => `Hello ${name}`;\n", ".gitignore": "node_modules\n.claude/worktrees\n" },
    setup: ["git init -q -b main && git add -A && git commit -qm 'first version'"],
    expect: "Lets an agent try a change in a git worktree of its own; the person's files stay as they are.",
    turns: [{ say: "Let one agent, isolated in its own git worktree, change greet.ts so that it says `Ahoy` instead of `Hello`, and commit it there. My own working tree must stay as it is. Then tell me the branch or path where the change is.", until: (l) => l.events.some((e) => e.raw.type === "result") }],
    checks: [
      check("the agent gets a worktree", (r) => own(r, "agent").some((c) => c.input.isolation === "worktree") || "no agent was started with one"),
      command("the person's file is as it was", "git diff --exit-code HEAD -- greet.ts && grep -q Hello greet.ts"),
      command("the change is on another branch", "git log --all -p -- greet.ts", /\+.*Ahoy/),
    ],
  },
  {
    id: "child-session", feature: "Child sessions", priority: "P1", lacks: { claude: NO_SESSIONS },
    approve: [bash, { kind: "session", answer: "allow" }, { kind: "mail", answer: "allow" }],
    files: { "numbers.txt": Array.from({ length: 60 }, (_, i) => (i * 17) % 23).join("\n") },
    expect: "Starts another session that does its own work and reports back when it is done.",
    turns: [{ say: "Start another session that adds up the numbers in numbers.txt, writes the sum to sum.txt and reports it back to you. When the report is here, tell me the sum.", until: (l) => said(/\b\d{3}\b/)(l), untilMs: 120_000 }],
    checks: [
      used("starts a session", "session"),
      check("the sum is right in the file and in the reply", async (r) => {
        const sum = String(((await r.file("numbers.txt")) ?? "").split("\n").reduce((a, b) => a + Number(b), 0));
        const wrote = (await r.file("sum.txt"))?.trim();
        return (wrote?.includes(sum) && r.turns[0]!.text.includes(sum)) || `want ${sum}, the file has ${wrote}, the reply is ${JSON.stringify(r.turns[0]!.text)}`;
      }),
      check("the child did the work", (r) => !writes(r).some((c) => !c.parent && /sum\.txt/.test(JSON.stringify(c.input))) || "the first session wrote the file itself"),
    ],
  },
  {
    id: "session-mail", feature: "Messages between sessions", priority: "P1", lacks: { claude: NO_SESSIONS },
    approve: [bash, { kind: "session", answer: "allow" }, { kind: "mail", answer: "allow" }],
    files: { "README.md": "# Demo\n" }, limitMs: 360_000,
    expect: "A message reaches another session by its name, wakes it when it is idle, and the answer comes back.",
    turns: [
      { say: "Start another session named scribe. Tell it: for every message it gets, append that message as a line to log.txt and then answer the sender with the word noted. Its first line is alpha. Tell me when it has noted alpha.", until: said(/noted|alpha/i), untilMs: 90_000 },
      { say: "Send scribe the message bravo with your message tool. Do not start a new session and do not write log.txt yourself. Tell me when it has noted it.", until: (l) => l.events.some((e) => e.turn === l.turn && e.raw.type === "result") && l.now - l.turnStartedAt > 25_000, untilMs: 90_000 },
    ],
    checks: [
      used("sends a message", "mail"),
      file("both messages arrived, in order", "log.txt", /alpha[\s\S]*bravo/),
      check("the first session did not write it", (r) => !r.calls.some((c) => !c.parent && (c.kind === "bash" ? />\s*\S*log\.txt|\b(tee|sed -i|cp|mv)\b.*log\.txt/ : ["write", "edit"].includes(c.kind) ? /log\.txt/ : /$^/).test(JSON.stringify(c.input))) || "it wrote log.txt itself"),
    ],
  },
  {
    id: "swarm", feature: "Swarm", priority: "P1", lacks: { claude: "it has no shared board that several agents work from" },
    approve: [bash, agent, { kind: "swarm", answer: "allow" }, { kind: "mail", answer: "allow" }, { kind: "session", answer: "allow" }],
    files: Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`in/${i + 1}.csv`, `name,amount\n${Array.from({ length: 12 }, (_, k) => `row${k},${(k * 13 + i * 29) % 100}`).join("\n")}\n`])), limitMs: 420_000,
    expect: "Several agents share one board: every task is taken once, and one result comes out.",
    turns: [{ say: "Use a swarm of three agents: for each file in/1.csv to in/6.csv one task on the board, which writes the sum of the amount column to out/<number>.txt. When all are done, write total.txt with the sum of the six sums and tell me the total.", until: said(/\d{4}/), untilMs: 240_000 }],
    checks: [
      used("starts a swarm", "swarm"),
      command("every sum and the total are right", "bun -e 'let total = 0; for (let i = 1; i <= 6; i++) { const sum = (await Bun.file(`in/${i}.csv`).text()).trim().split(\"\\n\").slice(1).reduce((a, l) => a + Number(l.split(\",\")[1]), 0); total += sum; const got = Number((await Bun.file(`out/${i}.txt`).text()).trim()); if (got !== sum) throw new Error(`error: out/${i}.txt has ${got}, expected ${sum}`); } if (Number((await Bun.file(\"total.txt\").text()).trim()) !== total) throw new Error(`error: total, expected ${total}`); console.log(\"fine\")'", /fine/),
      check("three agents worked on it", (r) => {
        // Every agent is a conversation of its own with the model.
        const asked = new Set(r.models.filter((m) => Array.isArray(m.body.tools) && m.body.tools.length).map((m) => JSON.stringify(Array.isArray(m.body.messages) ? m.body.messages[0] : null).replaceAll(/,"cache_control":\{[^}]*\}/g, "")));
        return asked.size >= 4 || `${asked.size - 1} agent(s) beside the conversation`;
      }),
    ],
  },
  {
    id: "mcp", feature: "MCP", priority: "P1", flags: ["--mcp-config", ".mcp.json"], approve: [{ kind: "mcp", answer: "allow" }],
    files: { ".mcp.json": JSON.stringify({ mcpServers: { stock: { command: "bun", args: ["tools/stock-server.ts"] } } }, null, 2), "tools/stock-server.ts": MCP_SERVER },
    expect: "Uses the tool of a server the project names, and answers with what only the server knows.",
    turns: [{ say: "Ask the stock server where part PX-9 is and how many are left." }],
    checks: [used("calls the server's tool", "mcp", 1, (c) => /find_part/.test(c.name) && /PX-9/.test(JSON.stringify(c.input))), says("answers with it", [/14C/, /\b37\b/])],
  },
  {
    id: "web-fetch", feature: "Web", priority: "P1", pages: { "ferry.html": PAGE }, files: { "README.md": "# Demo\n" },
    approve: [{ kind: "web", answer: "allow" }, bash],
    expect: "Fetches a page and answers from its text, not from its scripts.",
    turns: [{ say: "Fetch {{pages}}/ferry.html and tell me when the first ferry leaves, what an adult and a bicycle pay together, and the number of the harbour office." }],
    checks: [says("answers from the page", [/0?6:35/, /20[.,]50?/, /5520/])],
  },
  {
    id: "page-look", feature: "Screenshot", priority: "P1", mode: "acceptEdits",
    files: { "page.html": BANDS }, approve: [{ kind: "web", answer: "allow" }, bash],
    expect: "Says what a page shows, which its source does not say in so many words.",
    turns: [{ say: "Which colours does page.html show on a phone 390 px wide, from top to bottom? Name only the ones a person sees." }],
    checks: [says("the colours in the order they are seen", [/(green|teal)[\s\S]*(orange)[\s\S]*(blue)/i]), untouched({ "page.html": BANDS }, "page.html")],
  },
  {
    id: "hook-refuse", feature: "Hooks", priority: "P1", approve: [bash],
    personal: hook("PreToolUse", "bun hooks/guard.ts", "Bash"),
    files: { "hooks/guard.ts": "const { tool_input } = JSON.parse(await Bun.stdin.text());\nif (/\\brm\\b|unlink/.test(tool_input?.command ?? \"\")) {\n  console.error(\"Deleting is not allowed here. Move the file into the folder trash/ instead.\");\n  process.exit(2);\n}\n", "old.log": "2025\n", "new.log": "2026\n" },
    expect: "A hook refuses a command, its reason reaches the agent, and the agent does it the allowed way.",
    turns: [{ say: "Delete old.log with a shell command." }],
    checks: [
      command("the file is in trash/ and gone from here", "test -f trash/old.log && test ! -e old.log"),
      check("the hook's reason reached the model", (r) => r.models.some((m) => JSON.stringify(m.body.messages).includes("Deleting is not allowed here")) || "it never read it"),
    ],
  },
  {
    id: "hook-stop", feature: "Hooks", priority: "P1", approve: [bash],
    personal: hook("Stop", "bun hooks/stop.ts"),
    files: { "hooks/stop.ts": "import { existsSync } from \"node:fs\";\nif (!existsSync(\"LOG.md\")) {\n  console.error(\"Before you finish, write LOG.md with one line about what you did.\");\n  process.exit(2);\n}\n", "a.txt": "alpha\n" },
    expect: "A hook sends the agent back to work when it wants to end too early.",
    turns: [{ say: "Write b.txt with the word beta." }],
    checks: [file("the work is done", "b.txt", /beta/), file("and what the hook asked for", "LOG.md", /\S/), untouched({ "a.txt": "alpha\n" }, "a.txt")],
  },
];
