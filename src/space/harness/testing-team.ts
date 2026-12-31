import { type AgentRun, createSpawner, type Spawner } from "./agents.ts";
import { runLoop } from "./loop.ts";
import { repair } from "./session.ts";
import { call, testContext } from "./testing-context.ts";
import { lastWords, type ScriptedModel, type ScriptedStep, scriptedModel } from "./testing-model.ts";
import { teamTools } from "./tools/team.ts";
import type { Message, ModelRequest, Session, SessionEntry, Tool, ToolContext, ToolOutcome } from "./types.ts";

/** A conversation's agent with the team's tools, whose subagents run the real loop against a scripted model. For tests. */
export function testTeam(opts: { tools?: Tool[]; steps?: ScriptedStep[]; over?: Partial<ToolContext>; command?: string[] } = {}): {
  ctx: ToolContext;
  model: ScriptedModel;
  spawner: Spawner;
  runs: AgentRun[];
  tools: Tool[];
  use(name: string, input: unknown, over?: Partial<ToolContext>): Promise<ToolOutcome & { text: string }>;
} {
  const model = scriptedModel(opts.steps);
  const base = testContext(opts.over);
  const runs: AgentRun[] = [];
  const spawner = createSpawner({
    home: base.home,
    cwd: base.cwd,
    model: () => "m",
    tools: () => tools,
    async run(a) {
      runs.push(a);
      const context: Omit<ToolContext, "toolUseId" | "signal"> = { ...base, agent: a.agent, cwd: a.cwd, dirs: a.dirs, spawnAgent: (s) => spawner.spawn(s, ctxOf(context, a.signal)) };
      const r = await runLoop({
        client: model,
        model: () => a.model,
        maxTokens: () => 1000,
        system: () => a.system,
        tools: () => a.tools,
        session: sessionOver(a.messages),
        context,
        signal: a.signal,
        permissions: { decide: () => ({ decision: "allow" }) },
        incoming: () => a.inbox().map((text) => ({ kind: "mail" as const, content: [{ type: "text" as const, text }] })),
        maxTurns: a.maxTurns,
      });
      return { text: r.text, stop: r.reason === "stuck" ? "error" : r.reason, ...(r.error ? { error: r.error } : {}), usage: r.usage, toolCalls: r.toolCalls };
    },
  });
  const ctxOf = (c: Omit<ToolContext, "toolUseId" | "signal">, signal: AbortSignal): ToolContext => ({ ...c, toolUseId: base.toolUseId, signal });
  const tools: Tool[] = [...(opts.tools ?? []), ...teamTools({ spawner, model: () => "m", ...(opts.command ? { command: opts.command } : {}) })];
  const bound = (over: Partial<ToolContext> = {}): ToolContext => {
    const ctx: ToolContext = { ...base, ...over, spawnAgent: (a) => spawner.spawn(a, ctx) };
    return ctx;
  };
  return { ctx: bound(), model, spawner, runs, tools, use: (name, input, over) => call(tools.find((t) => t.name === name)!, input, bound(over)) };
}

/** A step for the agent of this name only: its system prompt tells who it is. */
export const forAgent = (name: string, step: ScriptedStep, last?: RegExp): ScriptedStep => ({ ...step, when: (r: ModelRequest) => r.system.some((s) => s.includes(`You are the agent "${name}"`)) && (!last || last.test(lastWords(r.messages))) });

function sessionOver(messages: Message[]): Session {
  return {
    head: { type: "session", version: 1, id: "agent", cwd: "/", at: "" },
    entries: () => [],
    context: () => repair(messages),
    append(entry) {
      if (entry.type === "message") messages.push(entry.message);
      return { ...entry, uuid: crypto.randomUUID(), parent: null, at: "" } as SessionEntry;
    },
  };
}
