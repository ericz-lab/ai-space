import { describe, expect, test } from "bun:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildLiveTurn, buildTurns, latestTodos, type DevStep, type DevTurn, type ToolStep } from "../develop-turns.ts";
import { LangContext } from "../../i18n.ts";
import AgentTool from "./AgentTool.tsx";
import ApprovalCard, { DevelopWaitingStrip } from "./ApprovalCard.tsx";
import BashTool from "./BashTool.tsx";
import { TranscriptContext, noop } from "./context.ts";
import EditTool from "./EditTool.tsx";
import LookTool from "./LookTool.tsx";
import Markdown, { splitFences } from "./Markdown.tsx";
import { McpTool } from "./McpTool.tsx";
import { CompactDivider, StepList, ToolView } from "./Steps.tsx";
import ThinkingRow from "./ThinkingRow.tsx";
import { claudeHistory, claudeLive, claudeLiveEnd, codexLive, sessionCwd } from "./testing-streams.ts";
import TodoTool, { Checklist, DevelopTodoBar } from "./TodoTool.tsx";
import { AgentTurn, useSummary } from "./Turn.tsx";
import WebTool from "./WebTool.tsx";

const render = (el: ReactElement, lang: "en" | "zh" = "en") =>
  renderToStaticMarkup(h(LangContext.Provider, { value: lang }, h(TranscriptContext.Provider, { value: { cwd: sessionCwd, onOpenFile: noop, onReview: noop } }, el)));
/** The text a reader sees: tags dropped, entities read. */
const text = (html: string) => html.replace(/<span class="chat-tool-sep"[^>]*><\/span>/g, " · ").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();

const history = buildTurns(claudeHistory, "failed");
const first = history[0]!;
const tool = (steps: DevStep[], id: string) => steps.find((s): s is ToolStep => s.kind === "tool" && s.id === id)!;
const live = (events: unknown[], ended?: "done") => buildLiveTurn("Push the release", 1000, events.map((ev, i) => ({ ev, at: 1000 + i * 1000 })), ended);

describe("Claude Code's tools", () => {
  test("an edit: the file relative to the session, +/- in the row, the diff with the result's line numbers, Open file", () => {
    const html = render(h(EditTool, { step: tool(first.steps, "toolu_edit1") }));
    const words = text(html);
    expect(words).toContain("Edit · src/cli/list.ts");
    expect(html).toContain('class="add">+1</span>');
    expect(words).toContain("Open file");
    expect(html).toMatch(/develop-diff-line add"><span class="develop-diff-no"[^>]*><\/span><span class="develop-diff-no"[^>]*>4<\/span>/);
    expect(words).toContain('if (args.includes("--json")) return JSON.stringify(rows(), null, 2);');
  });

  test("a write is all added; a long diff is collapsed with Show all", () => {
    const html = render(h(EditTool, { step: tool(first.steps, "toolu_write1") }));
    expect(text(html)).toContain("Write · src/cli/list.test.ts");
    expect(html).toContain('class="add">+6</span>');
    const long: ToolStep = { kind: "tool", id: "w", name: "Write", input: { file_path: `${sessionCwd}/big.txt`, content: Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") }, output: "", state: "completed", children: [] };
    const big = text(render(h(EditTool, { step: long })));
    expect(big).toContain("Show all 40 lines");
    expect(big).not.toContain("line 30");
  });

  test("a command: its description, the command, exit status, the output's last lines", () => {
    const failed = text(render(h(BashTool, { step: tool(first.steps, "toolu_bash1") })));
    expect(failed).toContain("Run the new test · bun test src/cli/list.test.ts");
    expect(failed).toContain("exit 1");
    expect(failed).toContain("Failed");
    expect(failed).toContain("1 earlier line");
    expect(failed).toContain("1 fail");
    const ok = text(render(h(BashTool, { step: tool(first.steps, "toolu_bash2") }), "zh"));
    expect(ok).toContain("退出码 0");
  });

  test("a long command shows how it ended, live and read back", () => {
    const output = `${Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n")}\n3 tests FAILED`;
    const [turn] = buildTurns([
      { type: "user", message: { content: "test" } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "bun test" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", content: output, is_error: true }] } },
    ]);
    const shown = text(render(h(BashTool, { step: tool(turn!.steps, "b1") })));
    expect(shown).toContain("line 2999 3 tests FAILED");
  });

  test("a read and a search are one line with their count", () => {
    expect(text(render(h(LookTool, { step: tool(first.steps, "toolu_read1") })))).toContain("Read · src/cli/list.ts 5 lines");
    expect(text(render(h(LookTool, { step: tool(first.steps, "toolu_grep1") })))).toContain("Search · function rows in src 2 found");
  });

  test("web fetch, an MCP tool with its server, thinking, a sub-agent", () => {
    expect(text(render(h(WebTool, { step: tool(first.steps, "toolu_web1") })))).toContain("Fetch · bun.sh /docs/cli/test");
    expect(text(render(h(McpTool, { step: tool(first.steps, "toolu_mcp1") })))).toContain("github · search_issues · list --json");
    const thinking = first.steps.find((s) => s.kind === "thinking")!;
    expect(text(render(h(ThinkingRow, { step: thinking as Extract<DevStep, { kind: "thinking" }> })))).toBe("Thought for 2s");
    expect(text(render(h(ThinkingRow, { step: thinking as Extract<DevStep, { kind: "thinking" }> }), "zh"))).toBe("思考了 2 秒");
    expect(text(render(h(AgentTool, { step: tool(first.steps, "toolu_task1") })))).toContain("Agent · general-purpose · Check the docs mention the flag");
  });

  test("a sub-agent's nested steps, as the live stream gives them (open while it runs)", () => {
    const turn = live(claudeLive.slice(0, 8));
    const html = text(render(h(ToolView, { step: tool(turn.steps, "toolu_task9") })));
    expect(html).toContain("Agent · Explore · Find the release steps 1 step");
    expect(html).toContain("Find files · scripts/release*");
    expect(html).toContain("The release is scripts/release.ts.");
  });

  test("the to-do list: a closed row in the turn, each state in words, and the bar above the box", () => {
    const html = render(h(TodoTool, { step: tool(first.steps, "toolu_todo1") }));
    expect(text(html)).toContain("To-do · Add the --json flag 1 of 4");
    expect(html).not.toContain("<li");
    const items = [{ text: "a", status: "done" as const }, { text: "b", status: "active" as const }, { text: "c", status: "pending" as const }];
    const states = (ended: boolean, lang?: "zh") => [...render(h(Checklist, { items, ended }), lang).matchAll(/role="img" aria-label="([^"]*)"/g)].map((m) => m[1]);
    expect(states(false)).toEqual(["Done", "In progress", "To do"]);
    expect(states(true)).toEqual(["Done", "Not finished", "To do"]);
    expect(states(true, "zh")).toEqual(["已完成", "没有做完", "待做"]);
    const task = (name: string, input: Record<string, unknown>) => text(render(h(TodoTool, { step: { kind: "tool", id: "t", name, input, output: "ok", state: "completed", children: [] } })));
    expect(task("TaskCreate", { subject: "Read the notes" })).toContain("To-do · Read the notes");
    expect(task("TaskUpdate", { taskId: "2", status: "completed" })).toContain("To-do · #2");
    const bar = text(render(h(DevelopTodoBar, { items: latestTodos(history), running: false })));
    expect(bar).toBe("4 of 5 Document the flag in docs/cli.md");
    expect(text(render(h(DevelopTodoBar, { items: latestTodos(history), running: false }), "zh"))).toContain("4/5");
    expect(render(h(DevelopTodoBar, { items: null, running: true }))).toBe("");
  });
});

describe("Codex's events through the same renderers", () => {
  const turn = live(codexLive);

  test("a file change is one diff per file; the plan is the checklist; a command is a command", () => {
    const edit = render(h(EditTool, { step: tool(turn.steps, "call_2") }));
    expect(text(edit)).toContain("Edit · src/server.ts +1");
    expect(text(edit)).toContain("README.md");
    expect(edit).toContain('class="add">+2</span>');
    expect(text(render(h(TodoTool, { step: tool(turn.steps, "update_plan:1") })))).toContain("To-do · Change the default 1 of 3");
    expect(text(render(h(BashTool, { step: tool(turn.steps, "call_1") })))).toContain("Bash · rg -n PORT src exit 0");
  });

  test("its approval offers the session scope", () => {
    expect(text(render(h(StepList, { steps: turn.steps.filter((s) => s.kind === "approval"), onAnswer: async () => null })))).toContain("Allow for this session");
  });
});

describe("approvals and questions", () => {
  const request = live(claudeLive).steps.find((s) => s.kind === "approval") as Extract<DevStep, { kind: "approval" }>;

  test("Allow for this session only when the request offers the scope", () => {
    const offered = text(render(h(ApprovalCard, { step: request, onAnswer: async () => null })));
    expect(offered).toContain("git push origin v1.5.0");
    expect(offered).toMatch(/Deny Allow for this session Allow$/);
    const plain = text(render(h(ApprovalCard, { step: { ...request, scopes: [] }, onAnswer: async () => null })));
    expect(plain).not.toContain("for this session");
    expect(text(render(h(ApprovalCard, { step: { ...request, scopes: ["always"] }, onAnswer: async () => null })))).toMatch(/Deny Always allow Allow$/);
    expect(render(h(ApprovalCard, { step: request, onAnswer: async () => null }))).toContain('id="develop-ask-req-1"');
    expect(text(render(h(ApprovalCard, { step: request, onAnswer: async () => null }), "zh"))).toContain("本会话内都允许");
  });

  test("what is written to a file stands under its name", () => {
    const step = live([{ type: "approval_request", id: "w", tool: "Write", title: "notes.txt", body: "first\nsecond" }])!.steps.at(-1) as typeof request;
    expect(render(h(ApprovalCard, { step, onAnswer: async () => null }))).toContain("<pre>first\nsecond</pre>");
  });

  test("the strip names what waits, and nothing once nothing does", () => {
    expect(text(render(h(DevelopWaitingStrip, { live: live(claudeLive) })))).toBe("Waiting for you: Bash: git push origin v1.5.0");
    expect(render(h(DevelopWaitingStrip, { live: live([...claudeLive, ...claudeLiveEnd], "done") }))).toBe("");
    const asked = buildLiveTurn("q", 0, [{ ev: { type: "approval_request", id: "q1", tool: "AskUserQuestion", title: "Which?", questions: [{ id: "q", header: "Pick", question: "Which port?", options: [{ label: "3000" }], multiSelect: false }] }, at: 1 }]);
    expect(text(render(h(DevelopWaitingStrip, { live: asked }), "zh"))).toBe("等你处理：Which port?");
  });
});

describe("the turn", () => {
  test("an ended turn: one summary line by kind, its closing text, the changes card, the footer, the actions", () => {
    const html = render(h(AgentTurn, { turn: first, last: true, onFork: () => {} }));
    const words = text(html);
    expect(words).toContain("Worked for 46s · read 1 file, changed 2 files, ran 2 commands, searched once, looked on the web once, ran 1 sub-agent, used 1 tool");
    expect(html).toContain('aria-expanded="false"');
    // Folded: the work is not drawn, the answer is.
    expect(words).not.toContain("bun test src/cli/list.test.ts");
    expect(words).toContain("Added --json to list");
    expect(words).toContain("Changed 2 files +8 −0 Review");
    expect(words).toContain("46s · claude-opus-4-1");
    expect(words).toContain("Fork from here");
    expect(text(render(h(AgentTurn, { turn: first, last: false, onFork: () => {} })))).not.toContain("Fork from here");
    expect(text(render(h(AgentTurn, { turn: first, last: true }), "zh"))).toContain("工作了 46 秒 · 读了 1 个文件，改了 2 个文件，运行了 2 条命令");
  });

  test("how a turn ended: interrupted, failed", () => {
    expect(text(render(h(AgentTurn, { turn: history[2]!, last: false })))).toContain("Interrupted after 11s · read 1 file, ran 1 command");
    expect(text(render(h(AgentTurn, { turn: history[3]!, last: false })))).toContain("Failed after 3s · changed 1 file");
  });

  test("the compaction divider stands on its own", () => {
    expect(text(render(h(AgentTurn, { turn: history[1]!, last: false })))).toBe("Context compacted on request · 84k tokens before");
    expect(text(render(h(CompactDivider, { step: { kind: "compact", id: "c", trigger: "auto" } }), "zh"))).toBe("上下文已压缩");
  });

  test("a running turn says why the model service is asked again", () => {
    // As the running line under the transcript says it (DevelopConversation.tsx).
    const Line = ({ turn }: { turn: DevTurn }) => useSummary(turn);
    const turn = { ...live(claudeLive), retry: { key: "chat.retry.status" as const, detail: "502" } };
    expect(text(render(h(Line, { turn })))).toContain("Trying again: the model service failed with error 502…");
    expect(text(render(h(Line, { turn }), "zh"))).toContain("正在重试：模型服务出错（错误 502）…");
  });

  test("a running turn shows its last steps with the earlier ones folded; the ended one its tokens and cost", () => {
    const running = render(h(AgentTurn, { turn: live(claudeLive), last: false }));
    expect(text(running)).toContain("1 earlier step");
    expect(text(running)).not.toContain("Review");
    const ended = text(render(h(AgentTurn, { turn: live([...claudeLive, ...claudeLiveEnd], "done"), last: true })));
    expect(ended).toContain("42s · claude-sonnet-4-5 · 42k in · 1.3k out · $0.42");
  });
});

describe("replies", () => {
  test("code blocks are split out with their language; an unclosed one runs to the end", () => {
    expect(splitFences("Hi\n\n```ts\nconst a = 1;\n```\nBye")).toEqual([
      { kind: "md", text: "Hi\n" },
      { kind: "code", lang: "ts", code: "const a = 1;", open: false },
      { kind: "md", text: "Bye" },
    ]);
    // In a list: without its indent, so Copy gives the command as it is run.
    expect(splitFences("- a\n    ```py x\n    def f():\n        y\n    ```\n- ```\n  z\n  ```")).toEqual([
      { kind: "md", text: "- a" },
      { kind: "code", lang: "py", code: "def f():\n    y", open: false },
      { kind: "md", text: "- " },
      { kind: "code", lang: "", code: "z", open: false },
    ]);
    expect(splitFences("```npm install```\nb")).toEqual([{ kind: "md", text: "```npm install```\nb" }]);
    expect(splitFences("~~~\nhalf")).toEqual([{ kind: "code", lang: "", code: "half", open: true }]);
    const html = render(h(Markdown, { text: "Run:\n\n```bash\nbun test\n```" }));
    expect(text(html)).toBe("Run: bash Copy bun test");
    expect(text(render(h(Markdown, { text: "```\nx\n```" }), "zh"))).toBe("代码 复制 x");
  });
});

test("a turn too long for the model says what helps before the error; another error stands alone", () => {
  const failed = (error: string) => text(render(h(AgentTurn, { turn: { ...live(claudeLive, "done"), end: "failed" as const, error }, last: true })));
  expect(failed("Prompt is too long")).toContain("start a new conversation. Prompt is too long");
  expect(failed("exit code 1")).not.toContain("start a new conversation");
});

describe("a past turn's footer", () => {
  const lines = (turn?: Record<string, unknown>) => [
    { type: "user", uuid: "u1", timestamp: "2026-12-09T10:00:00.000Z", message: { content: "Fix it" }, ...(turn ? { turn } : {}) },
    { type: "assistant", uuid: "a1", timestamp: "2026-12-09T10:00:04.000Z", message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "Fixed." }] } },
  ];
  test("the figures its run logged: duration, tokens, cost, the same footer as a live turn's", () => {
    const [turn] = buildTurns(lines({ durationMs: 8_000, status: "done", usage: { inputTokens: 10, outputTokens: 200, cacheReadTokens: 30_000, cacheWriteTokens: 1_000 }, costUsd: 0.0421 }));
    const foot = text(render(h(AgentTurn, { turn: turn!, last: true })));
    expect(foot).toContain("8s · claude-sonnet-5-5");
    expect(foot).toMatch(/31k in · 200 out/);
    expect(foot).toContain("$0.04");
  });
  test("a cost worked out at list prices says so", () => {
    const [turn] = buildTurns(lines({ durationMs: 8_000, status: "done", costUsd: 0.0421, estimated: true }));
    expect(text(render(h(AgentTurn, { turn: turn!, last: true })))).toContain("≈ $0.04");
  });
  test("nothing logged: the duration its lines give and no numbers, never an estimate", () => {
    const [turn] = buildTurns(lines());
    const foot = text(render(h(AgentTurn, { turn: turn!, last: true }), "zh"));
    expect(foot).not.toMatch(/\$|tokens|输入|in ·/);
    expect(foot).toContain("claude-sonnet-5-5");
  });
});

test("a line of answers is taken off a reply's end only, not off the words before a code block", () => {
  expect(text(render(h(Markdown, { text: "Write:\n[[choices: a | b]]\n```\ncode\n```\nDone" })))).toContain("[[choices: a | b]]");
  expect(text(render(h(Markdown, { text: "Which?\n[[choices: a | b]]" })))).toBe("Which?");
});
