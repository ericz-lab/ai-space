import type { RunRegistry } from "../agents/runs.ts";
import { type TodoCall, isTodoTool, readTodos, todoProgress } from "../agents/todos.ts";
import type { ConversationPlan } from "../conversations/types.ts";
import { type Fields, fieldsOrNull } from "../decode.ts";
import { clip } from "../text.ts";

/**
 * The to-do list of each running turn (docs/work.md, `plan`), followed from its events: the answer to "how is it
 * going" without reading the work. Kept while the turn runs.
 */

const MAX_TEXT = 160;

export class RunPlans {
  private readonly plans = new Map<string, { calls: Map<string, TodoCall>; plan?: ConversationPlan }>();
  private readonly off: () => void;

  constructor(runs: Pick<RunRegistry, "watch" | "subscribe">) {
    this.off = runs.watch((news) => {
      if (news.type !== "run" || news.run.status !== "running") return;
      const { id } = news.run;
      this.plans.set(id, { calls: new Map() });
      runs.subscribe(id, 0, { onEvent: (ev) => this.heard(id, ev.line), onEnd: () => void this.plans.delete(id) });
    });
  }

  close(): void {
    this.off();
  }

  of(run: string): ConversationPlan | undefined {
    return this.plans.get(run)?.plan;
  }

  private heard(run: string, line: string): void {
    const at = this.plans.get(run);
    // Every event of every turn passes here: only those with a call or, once there was one, a result are read.
    if (!at || !(line.includes('"tool_use"') || (at.calls.size && line.includes('"tool_result"')))) return;
    let changed = false;
    for (const block of blocksOf(line)) {
      if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string" && isTodoTool(block.name)) {
        at.calls.set(block.id, { kind: "tool", name: block.name, input: fieldsOrNull(block.input) ?? {}, output: "", state: "running" });
        changed = true;
      } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const call = at.calls.get(block.tool_use_id);
        if (!call) continue;
        at.calls.set(block.tool_use_id, { ...call, output: wordsOf(block.content), state: block.is_error === true ? "failed" : "completed" });
        changed = true;
      }
    }
    if (!changed) return;
    const list = readTodos([{ id: run, steps: [...at.calls.values()] }]).lists.get(run);
    const { done, total, current } = todoProgress(list ?? []);
    if (total) at.plan = { text: clip((current?.text ?? list!.at(-1)!.text).replace(/\s+/g, " ").trim(), MAX_TEXT), done, of: total };
    else delete at.plan;
  }
}

function blocksOf(line: string): Fields[] {
  try {
    const content = fieldsOrNull(fieldsOrNull(JSON.parse(line))?.message)?.content;
    return Array.isArray(content) ? content.map(fieldsOrNull).filter((b) => b !== null) : [];
  } catch {
    return [];
  }
}

const wordsOf = (content: unknown): string => (typeof content === "string" ? content : Array.isArray(content) ? content.map((c: unknown) => fieldsOrNull(c)?.text).filter((x) => typeof x === "string").join("\n") : "");
