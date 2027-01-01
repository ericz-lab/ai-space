/**
 * Agents beside the conversation's own (docs/harness.md, Subagents): each has a context of its own, the tools of its
 * kind and the parent's permissions, and hands back its last words. Its context is kept while the parent lives, so it
 * can be asked more by its name. How one runs is the engine's (`run`, around loop.ts); who may run, with what, and
 * what the parent hears of it is decided here.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { frontMatter } from "../frontmatter.ts";
import { isReadOnlyCommand } from "./command.ts";
import { Instructions, projectRoot } from "./instructions.ts";
import { agentMessage, pendingMail, quoted } from "./mail.ts";
import { fitResult } from "./output.ts";
import { buildSystem, readEnvironment } from "./prompt.ts";
import type { Skill } from "./skills.ts";
import { openBoard } from "./swarm.ts";
import { failed } from "./tools/define.ts";
import type { Message, SpawnAgent, TokenUsage, Tool, ToolContext, ToolOutcome } from "./types.ts";
import { addWorktree, dropWorktree, type Worktree, worktreeChanges } from "./worktree.ts";

// ---------------------------------------------------------------- kinds

export type AgentKind = {
  name: string;
  /** For the parent's model: when to use it. */
  description: string;
  prompt: string;
  /** Tools by name; all the parent's when absent. */
  tools?: string[];
  without?: string[];
  /** Only reads: no file tools that write, and only commands that change nothing. */
  readOnly?: boolean;
  model?: string;
  maxTurns?: number;
};

const READS = "You cannot change anything: you have no tools that write, and Bash runs only commands that read.";

const BUILT_IN: AgentKind[] = [
  {
    name: "general",
    description: "Can do everything you can: research that takes many steps, or a separate piece of work with changes to files.",
    prompt: "Do the whole task you were given and nothing beside it. Decide yourself what the task leaves open, and say in your report what you decided.",
  },
  {
    name: "explore",
    description: "Only reads. Finds where something is and how it works, across many files. Say what to look for and how thorough to be.",
    prompt: `Your job is to search and read. ${READS}\nSearch broadly first, then read only the parts that matter. When a name finds nothing, try other names before you say that it is not there.\nReport the answer first, then the places as path:line with one line each on what is there. Do not paste whole files.`,
    readOnly: true,
  },
  {
    name: "plan",
    description: "Only reads. Works out how to make a change: the steps, the files, the risks.",
    prompt: `Your job is to plan a change. ${READS}\nRead the code that the change touches and what calls it. Look for existing code that already does part of it.\nReport the approach in two or three sentences, the steps in order with the files each one changes, how to check the result, and what can go wrong.`,
    readOnly: true,
  },
];

/** What people call the built-in ones elsewhere. */
const ALSO: Record<string, string> = { "general-purpose": "general", generalpurpose: "general", default: "general", worker: "general", explorer: "explore", search: "explore", planner: "plan", architect: "plan" };

const listed = (text: string) => text.replace(/^\[|\]$/g, "").split(",").map((t) => t.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
/** Claude Code's names for its own models; they mean nothing to another vendor, so the parent's model is used. */
const CLAUDE_ALIAS = /^(inherit|default|sonnet|opus|haiku|fable|opusplan)$/i;

function readKind(path: string): AgentKind | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const field = frontMatter(text);
  const prompt = text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
  if (!prompt) return null;
  // `tools` may be a YAML list, which `frontMatter` does not read as text.
  const list = (key: string): string[] => {
    const line = field(key);
    if (line) return listed(line);
    const items = new RegExp(`^${key}:[ \\t]*\\r?\\n((?:[ \\t]*-[ \\t]+.*\\r?\\n)+)`, "m").exec(text)?.[1] ?? "";
    return items.split("\n").map((l) => l.replace(/^\s*-\s+/, "").trim()).filter(Boolean);
  };
  const tools = list("tools");
  const without = list("disallowedTools");
  const model = field("model");
  const turns = Number(field("maxTurns"));
  return {
    name: field("name") || basename(path, ".md"),
    description: field("description") || "An agent of this project.",
    prompt,
    ...(tools.length && !tools.includes("*") ? { tools } : {}),
    ...(without.length ? { without } : {}),
    ...(model && !CLAUDE_ALIAS.test(model) ? { model } : {}),
    ...(Number.isInteger(turns) && turns > 0 ? { maxTurns: turns } : {}),
  };
}

/** The built-in kinds, the person's (`<home>/agents`) and the project's (`.claude/agents`); a later one replaces an earlier one of its name. */
export function loadAgentKinds(home: string, cwd: string): AgentKind[] {
  const kinds = new Map(BUILT_IN.map((k) => [k.name, k]));
  for (const dir of new Set([join(home, "agents"), join(projectRoot(cwd), ".claude", "agents"), join(cwd, ".claude", "agents")])) {
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    } catch {
      continue;
    }
    for (const f of files) {
      const kind = readKind(join(dir, f));
      if (kind) kinds.set(kind.name, kind);
    }
  }
  return [...kinds.values()];
}

/** Only the conversation's own agent talks to the person and starts sessions and swarms. */
const TOP_ONLY = new Set(["AskUserQuestion", "ExitPlanMode", "StartSession", "ListSessions", "Swarm", "Board"]);
/** Not for one that only reads: tools that change something, and those for commands in the background, of which it starts none. */
const WRITES = new Set(["Write", "Edit", "NotebookEdit", "Agent", "BashOutput", "KillShell"]);

/** Bash for an agent that only reads. The check is here and not a permission: no mode and no rule of the parent lifts it. */
function readingBash(bash: Tool): Tool {
  // What it could not use is not offered: nothing runs in the background, and there is nothing to commit.
  const reading = (description: string) => `${description.split("\n").filter((l) => !/run_in_background|^- Do not commit/.test(l)).join("\n")}\n\nYou may only run commands that read (ls, cat, git log, git diff, …). A command that changes something is refused.`;
  const { run_in_background: _, ...properties } = bash.schema.properties;
  return {
    ...bash,
    description: reading(bash.description),
    describe: (has) => reading(bash.describe?.(has) ?? bash.description),
    schema: { ...bash.schema, properties },
    parse(input) {
      const parsed = bash.parse(input);
      if (!parsed.ok) return parsed;
      const { command, run_in_background } = parsed.input as { command?: unknown; run_in_background?: unknown };
      if (typeof command === "string" && !run_in_background && isReadOnlyCommand(command)) return parsed;
      return { ok: false, error: "you are an agent that only reads, and this command may change something. Use Read, Glob, Grep or a plain reading command, one without redirections. If the change is needed, say so in your report." };
    },
  };
}

/** The tools of an agent of this kind, from its parent's: never one the parent has not. */
export function toolsFor(kind: AgentKind, parent: Tool[], opts: { depth: number; board: boolean }): Tool[] {
  const has = (list: string[], name: string) => list.some((t) => t.replace(/\(.*$/s, "") === name);
  return parent.flatMap((tool) => {
    const { name } = tool;
    if (name === "Board" ? !opts.board : TOP_ONLY.has(name)) return [];
    if (name === "Agent" && opts.depth >= MAX_DEPTH) return [];
    // How it reaches the others is not the kind's to leave out.
    if (name === "Board" || name === "SendMessage") return [tool];
    if (kind.tools && !has(kind.tools, name)) return [];
    if (kind.without && has(kind.without, name)) return [];
    if (!kind.readOnly) return [tool];
    if (WRITES.has(name) || name.startsWith("mcp__")) return [];
    return [name === "Bash" ? readingBash(tool) : tool];
  });
}

// ---------------------------------------------------------------- running them

export type AgentRun = {
  agent: { id: string; name: string; depth: number };
  /** The call that started it: `parent_tool_use_id` of its events. */
  toolUseId?: string;
  system: string[];
  tools: Tool[];
  /** Added to in place, also when the run fails or is stopped: the agent's context for the next time. */
  messages: Message[];
  model: string;
  cwd: string;
  dirs: string[];
  maxTurns: number;
  signal: AbortSignal;
  /** What was said to it since the last call, for before each model call. */
  inbox(): string[];
};
export type AgentEnd = { text: string; stop: "done" | "max_turns" | "aborted" | "error"; error?: string; usage: TokenUsage; toolCalls: number };

export type AgentResult = { name: string; kind: string; ok: boolean; stop: AgentEnd["stop"]; text: string; error?: string; usage: TokenUsage; toolCalls: number; worktree?: { path: string; branch: string; changes: string } };

export type SpawnerOptions = {
  run(run: AgentRun): Promise<AgentEnd>;
  /** The conversation's own tools, asked at every start. */
  tools(): Tool[];
  model(): string;
  home: string;
  cwd: string;
  /** The skills its `Skill` tool may load. */
  skills?(): Skill[] | Promise<Skill[]>;
};

/** The conversation's agent is 0, one it starts is 1, and one of that is 2 and starts none. */
export const MAX_DEPTH = 2;
const MAX_RUNNING = 16;
const MAX_TURNS = 100;
const MAX_REPORT = 20_000;

type Agent = {
  id: string;
  name: string;
  kind: AgentKind;
  depth: number;
  /** The agent that started it; null for the conversation's own. */
  parent: string | null;
  background: boolean;
  toolUseId?: string;
  messages: Message[];
  system: string[];
  tools: Tool[];
  model: string;
  cwd: string;
  dirs: string[];
  worktree?: Worktree & { gone?: boolean };
  inbox: string[];
  running: boolean;
  abort: AbortController;
  /** The run it is in. Once `signal` is aborted it reads nothing any more, though what it called may take a moment to end. */
  run?: { signal: AbortSignal; over: Promise<void> };
  board?: string;
};

export interface Spawner {
  /** ToolContext.spawnAgent, for the agent whose context `ctx` is. */
  spawn(agent: SpawnAgent, ctx: ToolContext): Promise<ToolOutcome>;
  /** As `spawn`, waits and answers what came out; `board`: the swarm it belongs to. Throws when it cannot start. */
  start(agent: SpawnAgent, ctx: ToolContext, opts?: { board?: string; signal?: AbortSignal }): Promise<AgentResult>;
  /** Says something to an agent of this conversation; null when there is none of that name. */
  send(to: string, text: string, ctx: ToolContext): Promise<ToolOutcome> | null;
  /** Whether a message waits that the agent of `ctx` reads before its next step. */
  unread(ctx: ToolContext): boolean;
  kinds(): AgentKind[];
  /** The swarm the agent of `ctx` is in; for the conversation's own agent the last one it started. */
  board(ctx: ToolContext): string | undefined;
  list(): { id: string; name: string; kind: string; running: boolean }[];
  /** Stops them all: the conversation ends. */
  close(): void;
}

export const AGENT_NAME = /^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,39}$/u;
/** Names that mean somebody else in `SendMessage`. */
export const RESERVED = new Set(["main", "parent"]);

export function createSpawner(opts: SpawnerOptions): Spawner {
  const agents = new Map<string, Agent>();
  let lastBoard: string | undefined;
  const running = () => [...agents.values()].filter((a) => a.running);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  /** The one called so: a running one before an ended one, the latest first. */
  const find = (name: string): Agent | undefined => {
    const all = [...agents.values()].reverse().filter((a) => a.id === name || same(a.name, name));
    return all.find((a) => a.running) ?? all[0];
  };

  function nameFor(given: string | undefined, kind: string): string {
    if (given) {
      if (!AGENT_NAME.test(given)) throw new Error(`"${given}" cannot be a name. Use a short one of letters, digits and -, for example "api-tests".`);
      if (RESERVED.has(given.toLowerCase())) throw new Error(`The name "${given}" is taken. Give the agent another one.`);
      if (running().some((a) => same(a.name, given))) throw new Error(`An agent named "${given}" is running already. Send it a message with SendMessage, or start another one under another name.`);
      return given;
    }
    for (let n = 1; ; n++) if (!find(`${kind}-${n}`)) return `${kind}-${n}`;
  }

  async function make(a: SpawnAgent, ctx: ToolContext, board?: string): Promise<Agent> {
    const depth = (ctx.agent?.depth ?? 0) + 1;
    if (depth > MAX_DEPTH) throw new Error("You are too deep to start agents of your own. Do this part yourself.");
    if (running().length >= MAX_RUNNING) throw new Error(`${MAX_RUNNING} agents are running, which is the limit. Wait until one has reported, or do this part yourself.`);
    const wanted = a.type?.trim() || "general";
    const kinds = loadAgentKinds(opts.home, opts.cwd);
    const kind = kinds.find((k) => k.name === wanted) ?? kinds.find((k) => same(k.name, wanted)) ?? kinds.find((k) => k.name === ALSO[wanted.toLowerCase()]);
    if (!kind) throw new Error(`There is no kind of agent "${wanted}". The kinds are: ${kinds.map((k) => k.name).join(", ")}.`);
    const above = ctx.agent ? agents.get(ctx.agent.id) : undefined;
    const id = randomBytes(4).toString("hex");
    const agent: Agent = {
      id,
      name: nameFor(a.name?.trim(), kind.name),
      kind,
      depth,
      parent: ctx.agent?.id ?? null,
      background: false,
      ...(a.toolUseId ? { toolUseId: a.toolUseId } : {}),
      messages: [],
      system: [],
      tools: toolsFor(kind, above?.tools ?? opts.tools(), { depth, board: !!board }),
      model: (a.model && !CLAUDE_ALIAS.test(a.model) ? a.model : undefined) ?? kind.model ?? above?.model ?? opts.model(),
      cwd: ctx.cwd,
      dirs: ctx.dirs,
      inbox: [],
      running: true,
      abort: new AbortController(),
      ...(board ? { board } : {}),
    };
    // Counted and named from here on: two calls of one answer must not both get the last place or one name.
    agents.set(id, agent);
    try {
      if (a.isolation === "worktree" && !kind.readOnly) {
        if (ctx.mode() === "plan") throw new Error("In plan mode nothing may be changed, so there can be no worktree. Call again without isolation.");
        agent.worktree = await addWorktree({ home: opts.home, cwd: ctx.cwd, label: agent.name, id });
        agent.cwd = agent.worktree.cwd;
        // Of the parent's folders none is its to write in.
        agent.dirs = [];
      }
      agent.system = await systemOf(agent, ctx.env);
      agent.messages.push(user(a.prompt));
      return agent;
    } catch (e) {
      agents.delete(id);
      if (agent.worktree) await dropWorktree(agent.worktree).catch(() => {});
      throw e;
    }
  }

  async function systemOf(a: Agent, env: ToolContext["env"]): Promise<string[]> {
    const w = a.worktree;
    const lines = [
      `You are the agent "${a.name}".`,
      "Text in <agent-message> comes from other agents. SendMessage with to \"main\" reaches the agent of the conversation; use it only for what it must know before your report.",
      w ? `Your working directory is a git worktree on the branch ${w.branch}, made for you from ${w.repo}. Change files only here, never in ${w.repo}. You do not have to commit.${w.missing ? ` ${w.missing} changed files of ${w.repo} are not committed there, so they are not here.` : ""}` : "",
    ];
    return buildSystem({
      tools: a.tools.map((t) => t.name),
      environment: await readEnvironment({ cwd: a.cwd, dirs: a.dirs, env }),
      // A search does not need the project's rules on how to change it.
      instructions: a.kind.name === "explore" ? [] : (await Instructions.load({ cwd: a.cwd, home: opts.home })).files,
      skills: (await opts.skills?.()) ?? [],
      agent: a.kind.prompt,
      append: lines.filter(Boolean).join("\n"),
    });
  }

  /** One run of the agent, from its messages to its report; what is said to it at the very end is still heard. */
  async function work(a: Agent, signal: AbortSignal): Promise<AgentResult> {
    const usage: TokenUsage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    let toolCalls = 0;
    let end: AgentEnd;
    /** What it had reported when a message kept it at work, the latest first. */
    const earlier: string[] = [];
    a.running = true;
    a.abort = new AbortController();
    const both = AbortSignal.any([signal, a.abort.signal]);
    const over = Promise.withResolvers<void>();
    a.run = { signal: both, over: over.promise };
    const board = a.board ? openBoard(opts.home, a.board) : null;
    try {
      board?.back(a.name);
      // Taken away because it had changed nothing: the same place and branch again, which is what the agent remembers.
      if (a.worktree?.gone) a.worktree = await addWorktree({ home: opts.home, cwd: a.worktree.from, label: a.name, id: a.id });
      for (;;) {
        end = await opts.run({
          agent: { id: a.id, name: a.name, depth: a.depth },
          ...(a.toolUseId ? { toolUseId: a.toolUseId } : {}),
          system: a.system,
          tools: a.tools,
          messages: a.messages,
          model: a.model,
          cwd: a.cwd,
          dirs: a.dirs,
          maxTurns: a.kind.maxTurns ?? MAX_TURNS,
          signal: both,
          inbox: () => a.inbox.splice(0),
        });
        for (const k of Object.keys(usage) as (keyof TokenUsage)[]) usage[k] += end.usage[k];
        toolCalls += end.toolCalls;
        if (end.stop !== "done" || !a.inbox.length || both.aborted) break;
        if (end.text.trim()) earlier.unshift(`Its report before a message came:\n${end.text.trim()}`);
        a.messages.push(user(a.inbox.splice(0).join("\n\n")));
      }
    } catch (e) {
      end = { text: "", stop: both.aborted ? "aborted" : "error", error: (e as Error).message, usage, toolCalls: 0 };
    }
    // What is said to it from here on is for its next run, which begins when this one is over.
    a.abort.abort();
    try {
      return await handedOver(a, end, earlier, usage, toolCalls);
    } finally {
      try {
        board?.leave(a.name);
        board?.close();
      } catch {
        /* the board is gone */
      }
      a.running = false;
      a.run = undefined;
      over.resolve();
    }
  }

  /** The result of a run, and what becomes of its worktree. */
  async function handedOver(a: Agent, end: AgentEnd, earlier: string[], usage: TokenUsage, toolCalls: number): Promise<AgentResult> {
    const said = end.text.trim();
    const result: AgentResult = { name: a.name, kind: a.kind.name, ok: end.stop === "done" && !!said, stop: end.stop, text: [said, ...earlier].filter(Boolean).join("\n\n"), usage, toolCalls, ...(end.error ? { error: end.error } : {}) };
    if (a.worktree && !a.worktree.gone) {
      const changes = await worktreeChanges(a.worktree);
      if (changes) result.worktree = { path: a.worktree.path, branch: a.worktree.branch, changes };
      else {
        await dropWorktree(a.worktree);
        a.worktree.gone = true;
      }
    }
    return result;
  }

  const outcome = async (a: Agent, r: AgentResult, ctx: ToolContext): Promise<ToolOutcome> => ({
    // A file of its own for a long report: one call may start several agents.
    content: await fitResult({ ...ctx, toolUseId: `${ctx.toolUseId}-${a.id}` }, reportOf(r), MAX_REPORT),
    ...(r.ok || (r.stop === "max_turns" && r.text) ? {} : { isError: true }),
    detail: { agentId: a.id, agentName: r.name, agentType: r.kind, status: r.ok ? "completed" : r.stop, totalToolUseCount: r.toolCalls, totalTokens: tokensOf(r.usage), usage: r.usage, ...(r.worktree ? { worktree: r.worktree } : {}) },
  });

  /** Runs it as a job; its report reaches the conversation by itself. */
  function behind(a: Agent, description: string, ctx: ToolContext) {
    a.background = true;
    return ctx.jobs.start({
      kind: "agent",
      description,
      toolUseId: ctx.toolUseId,
      run: async (signal) => {
        const r = await work(a, signal);
        const o = await outcome(a, r, ctx);
        return { ok: !o.isError, report: String(o.content) };
      },
      output: () => progress(a),
    });
  }

  async function deliver(a: Agent, words: string, ctx: ToolContext): Promise<ToolOutcome> {
    // Two agents that wake each other would never end; only the one it reports to asks it more.
    const mayWake = (ctx.agent?.id ?? null) === a.parent;
    while (mayWake && a.run?.signal.aborted) {
      await a.run.over;
      if (ctx.signal.aborted) return failed("Stopped before the message was sent.");
    }
    if (a.running && !a.run?.signal.aborted) {
      a.inbox.push(words);
      return { content: `Sent. "${a.name}" is working and reads it before its next step.`, detail: { agentId: a.id, status: "queued" } };
    }
    if (!mayWake) return failed(`"${a.name}" has ended and does not read messages any more. Go on without its answer.`);
    if (running().length >= MAX_RUNNING) return failed(`${MAX_RUNNING} agents are running, which is the limit. Send the message again when one has reported.`);
    a.running = true;
    a.toolUseId = ctx.toolUseId;
    a.messages.push(user(words));
    if (a.background) {
      const job = behind(a, `Ask ${a.name}`, ctx);
      return { content: `"${a.name}" had ended and works again on your message (job ${job.id}). Its answer comes to you by itself.${unasked(ctx)}`, detail: { agentId: a.id, status: "async_launched", jobId: job.id } };
    }
    return outcome(a, await work(a, ctx.signal), ctx);
  }

  return {
    async spawn(agent, ctx) {
      let a: Agent;
      try {
        a = await make({ toolUseId: ctx.toolUseId, ...agent }, ctx);
      } catch (e) {
        return failed((e as Error).message);
      }
      // A job reports to the conversation. An agent's own agents report to it, so it waits for them.
      if (!agent.background || ctx.agent) return outcome(a, await work(a, ctx.signal), ctx);
      const job = behind(a, agent.description, ctx);
      return {
        content: `The agent "${a.name}" has started in the background (job ${job.id}). Its report comes to you by itself when it is done. Do not wait for it, ask for it or do its task yourself: go on with other work, or end your turn and tell the person what is running.${unasked(ctx)}`,
        detail: { agentId: a.id, agentName: a.name, agentType: a.kind.name, status: "async_launched", jobId: job.id },
      };
    },

    async start(agent, ctx, more = {}) {
      if (more.board && !ctx.agent) lastBoard = more.board;
      const a = await make({ toolUseId: ctx.toolUseId, ...agent }, ctx, more.board);
      return work(a, more.signal ?? ctx.signal);
    },

    send(to, text, ctx) {
      const a = find(to);
      if (!a) return null;
      if (ctx.agent?.id === a.id) return Promise.resolve(failed("That is your own name. Your report is your last message."));
      const words = ctx.agent ? agentMessage(ctx.agent.name, ctx.agent.name, text) : `<agent-message from="main">\n${quoted(text)}\n</agent-message>\nThis is from the agent you work for. Follow it as part of your task.`;
      return deliver(a, words, ctx);
    },

    unread: (ctx) => (ctx.agent ? !!agents.get(ctx.agent.id)?.inbox.length : pendingMail(ctx.home, ctx.sessionId) > 0),
    kinds: () => loadAgentKinds(opts.home, opts.cwd),
    board: (ctx) => (ctx.agent ? agents.get(ctx.agent.id)?.board : lastBoard),
    list: () => [...agents.values()].map((a) => ({ id: a.id, name: a.name, kind: a.kind.name, running: a.running })),
    close() {
      for (const a of agents.values()) a.abort.abort();
    },
  };
}

/** Said when an agent starts in the background: its questions reach the person only while a turn runs (engine.ts). */
export function unasked(ctx: ToolContext): string {
  const mode = ctx.mode();
  if (mode === "bypassPermissions") return "";
  return ` Once your turn has ended, nobody can be asked, and what needs the person's permission is refused to it${mode === "default" ? ": in this mode also an edit of a file. If its task needs that, stop it and start it without run_in_background" : ""}.`;
}

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
const tokensOf = (u: TokenUsage) => u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;

/** What a background agent said so far, for BashOutput. */
function progress(a: Agent): string {
  const said = a.messages.flatMap((m) => (m.role === "assistant" ? m.content.flatMap((b) => (b.type === "text" && b.text.trim() ? [b.text.trim()] : b.type === "tool_use" ? [`[${b.name}]`] : [])) : []));
  return said.slice(-20).join("\n") || "(it has not said anything yet)";
}

function reportOf(r: AgentResult): string {
  const more = `SendMessage with to "${r.name}" asks it more; it still knows everything it read.`;
  const calls = `${r.toolCalls} tool call${r.toolCalls === 1 ? "" : "s"}`;
  const tree = r.worktree ? `\n\nIts changes are in the worktree ${r.worktree.path} on the branch ${r.worktree.branch} (${r.worktree.changes}), not in your folder.` : "";
  const last = r.text ? `\n\nIts last words:\n${r.text}` : "";
  if (r.ok) return `${r.text}${tree}\n\n[agent "${r.name}" (${r.kind}), ${calls}. ${more}]`;
  if (r.stop === "aborted") return `The agent "${r.name}" was stopped before it finished, after ${calls}. It may have done part of its work.${last}${tree}`;
  if (r.stop === "max_turns") return `The agent "${r.name}" was cut off at its limit of steps, after ${calls}: its work is not finished.${last}${tree}\n\nTo let it go on, tell it so with SendMessage to "${r.name}".`;
  if (r.stop === "done") return `The agent "${r.name}" ended without a report, after ${calls}. Ask it for one: SendMessage with to "${r.name}".${last}${tree}`;
  return `The agent "${r.name}" failed after ${calls}: ${r.error || "no reason was given"}${last}${tree}\n\n${more}`;
}
