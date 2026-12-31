import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileMemory } from "./files.ts";
import { createJobs } from "./jobs.ts";
import type { PermissionMode, Todo, Tool, ToolContext, ToolOutcome } from "./types.ts";

/** A `ToolContext` over a fresh directory, for tests of tools. `call` parses the input as the loop does and runs it. */
export function testContext(over: Partial<ToolContext> = {}): ToolContext & { root: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-tools-")));
  let mode: PermissionMode = "default", todos: Todo[] = [];
  return {
    root,
    sessionId: `test-${root.slice(-6)}`,
    cwd: root,
    dirs: [],
    // Beside the work, not in it: what the harness keeps is not among the files a search finds.
    home: realpathSync.native(mkdtempSync(join(tmpdir(), "harness-home-"))),
    env: { PATH: process.env.PATH, HOME: root },
    mode: () => mode,
    setMode: (m) => void (mode = m),
    signal: new AbortController().signal,
    toolUseId: "toolu_test",
    files: createFileMemory(),
    jobs: createJobs(),
    sandbox: { kind: "none", wrap: (command) => ["bash", "-c", command] },
    todos: { get: () => todos, set: (t) => void (todos = t) },
    spawnAgent: () => Promise.reject(new Error("no agents in this test")),
    ask: () => Promise.reject(new Error("no model in this test")),
    ...over,
  };
}

let calls = 0;
export async function call(tool: Tool, input: unknown, ctx: ToolContext): Promise<ToolOutcome & { text: string }> {
  const parsed = tool.parse(input);
  const out: ToolOutcome = parsed.ok ? await tool.run(parsed.input, { ...ctx, toolUseId: `toolu_${++calls}` }) : { content: parsed.error, isError: true };
  return { ...out, text: typeof out.content === "string" ? out.content : out.content.map((b) => (b.type === "text" ? b.text : `<${b.type}>`)).join("\n") };
}
