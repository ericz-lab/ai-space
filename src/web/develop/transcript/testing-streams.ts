/**
 * Recorded stream lines for the Develop transcript's tests and its panel proof, in the shapes the
 * runtimes write them (no content from a real session):
 *
 * - `claudeHistory`: Claude Code's own transcript lines (`~/.claude/projects/<dir>/<sid>.jsonl`,
 *   2.1.x): `user`/`assistant` lines with `timestamp`, `message.model`, `toolUseResult` (an edit's
 *   `structuredPatch`, a read's `file.numLines`, a search's `numFiles`), `thinkingDurationMs`, a
 *   `compact_boundary` with `compactMetadata` and the summary message after it, an interrupted turn.
 * - `claudeLive`: Claude Code's `stream-json` as a live turn streams it (`system` init, text deltas,
 *   a sub-agent's lines with `parent_tool_use_id`, ai-space's `approval_request` with the scopes the
 *   request offered, the `result` with `usage`, `total_cost_usd` and the turn's own `turn_cost_usd`).
 * - `codexLive`: the Codex adapter's translation of `codex app-server` items (codex-live.ts): a
 *   command, a file change with its per-file diffs, the plan, a reasoning summary, an approval.
 */

const CWD = "/work/notes";
const T0 = Date.parse("2026-12-09T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

const user = (s: number, content: unknown, extra: Record<string, unknown> = {}) => ({ type: "user", timestamp: at(s), message: { role: "user", content }, ...extra });
const assistant = (s: number, content: unknown[], extra: Record<string, unknown> = {}) => ({ type: "assistant", timestamp: at(s), message: { id: `msg_${s}`, model: "claude-opus-4-1", role: "assistant", content }, ...extra });
const result = (s: number, id: string, content: unknown, toolUseResult?: unknown, isError = false) => user(s, [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }], toolUseResult !== undefined ? { toolUseResult } : {});

export const sessionCwd = CWD;

export const claudeHistory: unknown[] = [
  user(0, "Add a --json flag to the list command, and keep the table as the default."),
  assistant(2, [{ type: "thinking", thinking: "The list command lives in src/cli/list.ts; the flag goes into its parser.", signature: "sig" }], { thinkingDurationMs: 1800 }),
  assistant(3, [{ type: "tool_use", id: "toolu_todo1", name: "TodoWrite", input: { todos: [
    { content: "Read the list command", status: "completed", activeForm: "Reading the list command" },
    { content: "Add the --json flag", status: "in_progress", activeForm: "Adding the --json flag" },
    { content: "Write a test", status: "pending", activeForm: "Writing a test" },
    { content: "Run the tests", status: "pending", activeForm: "Running the tests" },
  ] } }]),
  result(3, "toolu_todo1", "Todos have been modified successfully."),
  assistant(4, [{ type: "tool_use", id: "toolu_read1", name: "Read", input: { file_path: `${CWD}/src/cli/list.ts` } }]),
  result(5, "toolu_read1", "1\timport { table } from \"./table.ts\";\n2\t\n3\texport function list(args: string[]) {\n4\t  return table(rows());\n5\t}", { type: "text", file: { filePath: `${CWD}/src/cli/list.ts`, numLines: 5, startLine: 1, totalLines: 5 } }),
  assistant(6, [{ type: "tool_use", id: "toolu_grep1", name: "Grep", input: { pattern: "function rows", path: `${CWD}/src`, output_mode: "files_with_matches" } }]),
  result(7, "toolu_grep1", "Found 2 files\nsrc/cli/rows.ts\nsrc/cli/list.ts", { mode: "files_with_matches", filenames: ["src/cli/rows.ts", "src/cli/list.ts"], numFiles: 2 }),
  assistant(9, [{ type: "tool_use", id: "toolu_edit1", name: "Edit", input: { file_path: `${CWD}/src/cli/list.ts`, old_string: "export function list(args: string[]) {\n  return table(rows());\n}", new_string: "export function list(args: string[]) {\n  if (args.includes(\"--json\")) return JSON.stringify(rows(), null, 2);\n  return table(rows());\n}" } }]),
  result(10, "toolu_edit1", `The file ${CWD}/src/cli/list.ts has been updated successfully.`, {
    filePath: `${CWD}/src/cli/list.ts`,
    oldString: "…", newString: "…",
    structuredPatch: [{ oldStart: 3, oldLines: 3, newStart: 3, newLines: 4, lines: [" export function list(args: string[]) {", "+  if (args.includes(\"--json\")) return JSON.stringify(rows(), null, 2);", "   return table(rows());", " }"] }],
  }),
  assistant(12, [{ type: "tool_use", id: "toolu_write1", name: "Write", input: { file_path: `${CWD}/src/cli/list.test.ts`, content: "import { expect, test } from \"bun:test\";\nimport { list } from \"./list.ts\";\n\ntest(\"--json prints rows\", () => {\n  expect(JSON.parse(list([\"--json\"]))).toBeArray();\n});\n" } }]),
  result(12, "toolu_write1", `File created successfully at: ${CWD}/src/cli/list.test.ts`, { type: "create", filePath: `${CWD}/src/cli/list.test.ts` }),
  assistant(14, [{ type: "tool_use", id: "toolu_bash1", name: "Bash", input: { command: "bun test src/cli/list.test.ts", description: "Run the new test" } }]),
  result(17, "toolu_bash1", "Exit code 1\nbun test v1.3.4\n\nsrc/cli/list.test.ts:\n✗ --json prints rows [2.10ms]\n  TypeError: rows is not a function\n\n 0 pass\n 1 fail", undefined, true),
  assistant(19, [{ type: "tool_use", id: "toolu_edit2", name: "MultiEdit", input: { file_path: `${CWD}/src/cli/list.ts`, edits: [{ old_string: "import { table } from \"./table.ts\";", new_string: "import { table } from \"./table.ts\";\nimport { rows } from \"./rows.ts\";" }] } }]),
  result(20, "toolu_edit2", `Applied 1 edit to ${CWD}/src/cli/list.ts`),
  assistant(22, [{ type: "tool_use", id: "toolu_bash2", name: "Bash", input: { command: "bun test src/cli", description: "Run the CLI tests" } }]),
  result(26, "toolu_bash2", "bun test v1.3.4\n\nsrc/cli/list.test.ts:\n✓ --json prints rows [1.90ms]\nsrc/cli/rows.test.ts:\n✓ rows are sorted [0.40ms]\n✓ rows skip hidden [0.30ms]\n\n 3 pass\n 0 fail\nRan 3 tests across 2 files. [41.00ms]"),
  assistant(27, [{ type: "tool_use", id: "toolu_task1", name: "Task", input: { description: "Check the docs mention the flag", subagent_type: "general-purpose", prompt: "Look through docs/ for the list command and say where --json should be documented." } }]),
  result(38, "toolu_task1", [{ type: "text", text: "docs/cli.md documents `list` under Commands; it has no flags section yet." }], { status: "completed", agentId: "a1", totalDurationMs: 11000, totalToolUseCount: 3 }),
  assistant(39, [{ type: "tool_use", id: "toolu_web1", name: "WebFetch", input: { url: "https://bun.sh/docs/cli/test", prompt: "How does bun test filter by file?" } }]),
  result(41, "toolu_web1", "Pass a path to run only the tests in it."),
  assistant(42, [{ type: "tool_use", id: "toolu_mcp1", name: "mcp__github__search_issues", input: { query: "list --json" } }]),
  result(43, "toolu_mcp1", "[]"),
  assistant(44, [{ type: "tool_use", id: "toolu_todo2", name: "TodoWrite", input: { todos: [
    { content: "Read the list command", status: "completed", activeForm: "Reading the list command" },
    { content: "Add the --json flag", status: "completed", activeForm: "Adding the --json flag" },
    { content: "Write a test", status: "completed", activeForm: "Writing a test" },
    { content: "Run the tests", status: "completed", activeForm: "Running the tests" },
    { content: "Document the flag in docs/cli.md", status: "pending", activeForm: "Documenting the flag" },
  ] } }]),
  result(44, "toolu_todo2", "Todos have been modified successfully."),
  assistant(46, [{ type: "text", text: "Added `--json` to `list`; the table stays the default.\n\n```ts\nif (args.includes(\"--json\")) return JSON.stringify(rows(), null, 2);\n```\n\nVerified: `bun test src/cli` passes (3 tests). Not verified: the docs, which still need the flag." }]),
  { type: "system", subtype: "compact_boundary", content: "Conversation compacted", timestamp: at(100), compactMetadata: { trigger: "manual", preTokens: 84210 } },
  user(100, "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion.", { isCompactSummary: true }),
  user(120, "Now document the flag."),
  assistant(122, [{ type: "tool_use", id: "toolu_read2", name: "Read", input: { file_path: `${CWD}/docs/cli.md` } }]),
  result(123, "toolu_read2", "1\t# CLI\n2\t\n3\t## Commands", { type: "text", file: { filePath: `${CWD}/docs/cli.md`, numLines: 3, startLine: 1, totalLines: 3 } }),
  assistant(125, [{ type: "tool_use", id: "toolu_bash3", name: "Bash", input: { command: "bun run docs:check", description: "Check the docs" } }]),
  user(131, [{ type: "text", text: "[Request interrupted by user for tool use]" }]),
  user(140, "Leave the docs. Bump the version instead."),
  assistant(142, [{ type: "text", text: "Bumping the version in package.json." }]),
  assistant(143, [{ type: "tool_use", id: "toolu_edit3", name: "Edit", input: { file_path: `${CWD}/package.json`, old_string: "\"version\": \"1.4.0\"", new_string: "\"version\": \"1.5.0\"" } }]),
];

export const claudeLive: unknown[] = [
  { type: "system", subtype: "init", model: "claude-sonnet-4-5", session_id: "s-live", cwd: CWD },
  { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Checking the " } } },
  { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "release script." } } },
  { type: "assistant", message: { model: "claude-sonnet-4-5", content: [{ type: "text", text: "Checking the release script." }] } },
  { type: "assistant", message: { model: "claude-sonnet-4-5", content: [{ type: "tool_use", id: "toolu_task9", name: "Task", input: { description: "Find the release steps", prompt: "…", subagent_type: "Explore" } }] } },
  { type: "assistant", parent_tool_use_id: "toolu_task9", message: { content: [{ type: "tool_use", id: "toolu_sub1", name: "Glob", input: { pattern: "scripts/release*" } }] } },
  { type: "user", parent_tool_use_id: "toolu_task9", message: { content: [{ type: "tool_result", tool_use_id: "toolu_sub1", content: "scripts/release.ts" }] }, tool_use_result: { filenames: ["scripts/release.ts"], numFiles: 1 } },
  { type: "assistant", parent_tool_use_id: "toolu_task9", message: { content: [{ type: "text", text: "The release is scripts/release.ts." }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_task9", content: [{ type: "text", text: "scripts/release.ts builds and tags." }] }] } },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_bash9", name: "Bash", input: { command: "git push origin v1.5.0", description: "Push the tag" } }] } },
  { type: "approval_request", id: "req-1", tool: "Bash", title: "git push origin v1.5.0", detail: "Push the tag", input: { command: "git push origin v1.5.0" }, scopes: ["session"] },
];

export const claudeLiveEnd: unknown[] = [
  { type: "approval_resolved", id: "req-1", decision: "allow" },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bash9", content: "To origin\n * [new tag] v1.5.0 -> v1.5.0" }] } },
  { type: "assistant", message: { content: [{ type: "text", text: "Pushed v1.5.0." }] } },
  { type: "result", subtype: "success", is_error: false, duration_ms: 42_000, total_cost_usd: 1.9, turn_cost_usd: 0.4213, usage: { input_tokens: 12, cache_read_input_tokens: 40_100, cache_creation_input_tokens: 2_300, output_tokens: 1_250 }, modelUsage: { "claude-sonnet-4-5": {} } },
];

export const codexLive: unknown[] = [
  { type: "assistant", message: { content: [{ type: "thinking", thinking: "Find where the port is read, then change the default." }] } },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "update_plan:1", name: "update_plan", input: { plan: [{ step: "Find the port setting", status: "completed" }, { step: "Change the default", status: "inProgress" }, { step: "Run the tests", status: "pending" }] } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "update_plan:1", content: "Plan updated" }] } },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "call_1", name: "Bash", input: { command: "rg -n PORT src" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_1", is_error: false, content: "src/server.ts:3:const PORT = 8080;" }] } },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "call_2", name: "Edit", input: { command: "src/server.ts, README.md", changes: [
    { path: "src/server.ts", kind: { type: "update" }, diff: "@@ -1,4 +1,4 @@\n import { serve } from \"bun\";\n \n-const PORT = 8080;\n+const PORT = Number(process.env.PORT ?? 3000);\n serve({ port: PORT });" },
    { path: "README.md", kind: { type: "update" }, diff: "@@ -10,2 +10,2 @@\n-The server listens on 8080.\n+The server listens on 3000 unless PORT is set." },
  ] } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_2", is_error: false, content: "@@ -1,4 +1,4 @@\n…" }] } },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "call_3", name: "Bash", input: { command: "bun test" } }] } },
  { type: "approval_request", id: "codex-7", tool: "Bash", title: "bun test", input: { command: "bun test", cwd: CWD }, scopes: ["session"] },
];
