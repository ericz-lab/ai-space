import { fieldsOrNull } from "../../decode.ts";
import { AGENT_NAME, type AgentResult, RESERVED, type Spawner, unasked } from "../agents.ts";
import { fitResult } from "../output.ts";
import { type Board, type BoardTask, type BoardView, createBoard, openBoard, type Refused } from "../swarm.ts";
import type { Tool, ToolContext, ToolOutcome } from "../types.ts";
import { defineTool, failed, parseInput } from "./define.ts";

const MAX_MEMBERS = 8;
const MAX_POST = 2_000;
const MAX_WAIT_S = 60;
/** Of one member's report, in the result of the whole swarm. */
const MAX_REPORT = 8_000;

type Member = { name: string; role: string; prompt: string; type?: string };
type SwarmInput = { goal: string; members: Member[]; tasks: string[]; run_in_background?: boolean };

// ---------------------------------------------------------------- the board in words

function taskLine(t: BoardTask): string {
  const how =
    t.state === "open"
      ? `OPEN${t.left_by ? ` ("${t.left_by}" had it and ended without finishing; look at what is there before you go on)` : ""}`
      : t.state === "claimed"
        ? `"${t.owner}" works on it`
        : `done by "${t.owner}"${t.result ? `: ${t.result}` : ""}`;
  return `- #${t.id} ${t.title}: ${how}`;
}

function boardText(view: BoardView, opts: { posts: string; members: boolean; /** Without the tasks that are done: how many there are. */ brief?: boolean }): string {
  const tasks = opts.brief ? view.tasks.filter((t) => t.state !== "done") : view.tasks;
  const done = view.tasks.length - tasks.length;
  return [
    `Tasks:\n${[...tasks.map(taskLine), ...(done ? [`(${done} ${tasks.length ? "more " : ""}are done; action "list" shows their results)`] : [])].join("\n") || "(none yet)"}`,
    ...(opts.members ? [`Members: ${view.members.map((m) => `"${m.name}"${m.state === "ended" ? " (has ended)" : ""}`).join(", ")}`] : []),
    ...(view.posts.length ? [`${opts.posts}:\n${view.posts.map((p) => `- ${p.author}: ${p.text}`).join("\n")}`] : []),
  ].join("\n\n");
}

const isRefused = (r: object): r is Refused => "error" in r;

function boardTool(spawner: Spawner): Tool {
  return defineTool({
    name: "Board",
    description: `The shared board of a swarm: tasks, and what the members found out. Every answer shows the tasks that are not done and the posts that are new to you.
Actions:
- list: only look; shows the results of finished tasks too, as wait does.
- add: put a new task on it (text: one line on what is to be done).
- claim: take a task (id; without id the first open one). Exactly one member gets it. Do this before you work on a task.
- done: your task is finished (text: the result in one or two sentences, with paths).
- release: give your task back unfinished.
- post: tell all members something they need (text): a decision, a name, a path, a finding.
- wait: wait for news from the others or a message to you, at most ${MAX_WAIT_S} s. Only when you can do nothing else.`,
    params: {
      action: { type: "string", required: true, values: ["list", "add", "claim", "done", "release", "post", "wait"], about: "What to do" },
      id: { type: "integer", min: 1, about: "The task's number, for claim, done and release", also: ["task_id", "taskId", "task"] },
      text: { type: "string", about: "For add, done and post", also: ["title", "message", "result", "content", "note"] },
      seconds: { type: "integer", min: 1, max: MAX_WAIT_S, about: "For wait: how long at most. Default 30." },
    },
    check: ({ action, text }) => (["add", "done", "post"].includes(action) && !text?.trim() ? `"${action}" needs text: ${action === "add" ? "what is to be done" : action === "done" ? "the result of the task" : "what the others should know"}.` : undefined),
    access: () => ({ kind: "none" }),
    async run(input, ctx) {
      const id = spawner.board(ctx);
      const board = id ? openBoard(ctx.home, id) : null;
      if (!board) return failed("There is no board: no swarm was started in this conversation. Start one with Swarm, or do the work without it.");
      const me = ctx.agent?.name ?? "main";
      try {
        const said = await act(board, me, input.action, input.id, input.text?.trim() ?? "", (input.seconds ?? 30) * 1000, ctx.signal, () => spawner.unread(ctx));
        const refused = typeof said !== "string";
        const view = ctx.agent ? board.read(me) : board.view();
        return {
          content: [refused ? said.error : said, boardText(view, { posts: ctx.agent ? "New posts" : "Posts", members: true, brief: input.action !== "list" && input.action !== "wait" })].filter(Boolean).join("\n\n"),
          ...(refused ? { isError: true } : {}),
          detail: { swarm: id, tasks: view.tasks },
        };
      } finally {
        board.close();
      }
    },
  });
}

async function act(board: Board, me: string, action: string, id: number | undefined, text: string, waitMs: number, signal: AbortSignal, unread: () => boolean): Promise<string | Refused> {
  switch (action) {
    case "add": {
      const made = board.add([text.replace(/\s+/g, " ").slice(0, 500)]);
      return isRefused(made) ? made : `Added #${made[0]!.id}. It is nobody's until somebody claims it.`;
    }
    case "claim": {
      const task = board.claim(me, id);
      return isRefused(task) ? task : `#${task.id} is yours: ${task.title}. When it is finished, call Board with action "done", id ${task.id} and the result.`;
    }
    case "done": {
      const task = board.done(me, id, text.slice(0, MAX_POST));
      return isRefused(task) ? task : `#${task.id} is done.`;
    }
    case "release": {
      const task = board.release(me, id);
      return isRefused(task) ? task : `#${task.id} is open again.`;
    }
    case "post":
      board.post(me, text.slice(0, MAX_POST));
      return text.length > MAX_POST ? `Posted, cut at ${MAX_POST} characters. Put long things into a file and post its path.` : "Posted.";
    case "wait": {
      const how = await board.waitForNews(me, waitMs, signal, unread);
      if (how === "news") return "";
      if (how === "mail") return "A message came for you. You read it now, before your next step.";
      return how === "alone"
        ? "No other member is at work any more, so nothing will come. Finish with what you have."
        : how === "all_wait"
          ? "Every other member waits too, so nothing will come. Do not wait again: decide yourself, post what you decided, and go on."
          : "Nothing new came. Do not wait again for the same thing: go on without it, or decide yourself and post what you decided.";
    }
    default:
      return "";
  }
}

// ---------------------------------------------------------------- the swarm

function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}
const listOf = (raw: unknown): unknown[] | null => {
  const list = typeof raw === "string" ? parsed(raw) : raw;
  return Array.isArray(list) ? list : null;
};

const MEMBER = {
  name: { type: "string", required: true, about: "A short name, for example \"api\"" },
  role: { type: "string", about: "One line: what this member is responsible for. The others read it.", also: ["description"] },
  prompt: { type: "string", required: true, about: "This member's part, with everything it has to know and the files it may change", also: ["task", "instructions"] },
  type: { type: "string", about: "The kind of agent, as in Agent. Default: general.", also: ["subagent_type", "kind"] },
} as const;
const FLAT = {
  goal: { type: "string", required: true, about: "What the swarm has to reach together, and how one can tell that it has", also: ["task", "objective"] },
  run_in_background: { type: "boolean", about: "true: go on at once; the result comes by itself later. Once your turn has ended nobody can be asked: what needs the person's permission is then refused" },
} as const;

function parseSwarm(raw: unknown): { ok: true; input: SwarmInput } | { ok: false; error: string } {
  const flat = parseInput("Swarm", FLAT, raw);
  if (!flat.ok) return flat;
  const fields = fieldsOrNull(typeof raw === "string" ? parsed(raw) : raw);
  const list = listOf(fields?.members);
  if (!list) return { ok: false, error: 'members must be a list, for example [{"name": "api", "role": "the server", "prompt": "…"}, {"name": "ui", "role": "the page", "prompt": "…"}].' };
  if (list.length < 2) return { ok: false, error: "A swarm has at least 2 members. For one, use Agent." };
  if (list.length > MAX_MEMBERS) return { ok: false, error: `A swarm has at most ${MAX_MEMBERS} members, not ${list.length}. Give each a larger part, or put the parts on the board as tasks.` };
  const members: Member[] = [];
  for (const [i, m] of list.entries()) {
    const one = parseInput("Swarm", MEMBER, m);
    if (!one.ok) return { ok: false, error: `Member ${i + 1}: ${one.error}` };
    const name = one.input.name.trim().replace(/[^\p{L}\p{N}_. -]+/gu, "-").slice(0, 40);
    if (!AGENT_NAME.test(name) || RESERVED.has(name.toLowerCase())) return { ok: false, error: `Member ${i + 1}: "${one.input.name}" cannot be a name. Use a short one of letters, digits and -.` };
    if (members.some((o) => o.name.toLowerCase() === name.toLowerCase())) return { ok: false, error: `Two members are named "${name}". Give each its own name.` };
    members.push({ name, role: (one.input.role ?? "").replace(/\s+/g, " ").trim(), prompt: one.input.prompt, ...(one.input.type ? { type: one.input.type } : {}) });
  }
  const tasks = (listOf(fields?.tasks) ?? []).flatMap((t) => {
    const title = typeof t === "string" ? t : fieldsOrNull(t)?.title;
    return typeof title === "string" && title.trim() ? [title.replace(/\s+/g, " ").trim().slice(0, 500)] : [];
  });
  return { ok: true, input: { ...flat.input, members, tasks: tasks.slice(0, 100) } };
}

const memberPrompt = (me: Member, input: SwarmInput) => `You are "${me.name}", one of ${input.members.length} agents that work at the same time on one goal.

The goal of all:
${input.goal}

The members:
${input.members.map((m) => `- "${m.name}"${m === me ? " (you)" : ""}: ${m.role || "a part of the goal"}`).join("\n")}

How you work together:
1. Call Board with action "list" first: it shows the tasks and what the others posted.
2. ${input.tasks.length ? 'Claim a task before you work on it ("claim"), and call "done" with the result when it is finished. Then claim the next one, until none is open. Never work on a task that another member has.' : 'Do your part below. When you see something else that must be done, "add" it as a task. Claim a task before you work on it, and call "done" when it is finished.'}
3. Post what the others need as soon as you know it: names, formats, paths, decisions ("post"). Post short facts, not greetings.
4. All of you change files in the same folder. Change only the files of your part. For a file of another member, tell them with SendMessage.
5. Never stop working because another member has not answered. Decide yourself, post it, and go on.
6. Before you end, "list" once more: fix what does not fit with what the others posted, and take an open task if you can do it.

Your part:
${me.prompt}`;

type Ended = AgentResult | { name: string; ok: false; error: string };
const CAUSE = { aborted: "it was stopped", max_turns: "it was cut off at its limit of steps", done: "it ended without a report", error: "it failed" } as const;

async function runSwarm(spawner: Spawner, input: SwarmInput, ctx: ToolContext, signal: AbortSignal, onEnd?: (name: string) => void): Promise<ToolOutcome> {
  const board = createBoard(ctx.home, input);
  const one = async (m: Member): Promise<Ended> => {
    try {
      return await spawner.start({ description: m.role || m.name, prompt: memberPrompt(m, input), name: m.name, ...(m.type ? { type: m.type } : {}) }, ctx, { board: board.id, signal });
    } catch (e) {
      board.leave(m.name);
      return { name: m.name, ok: false, error: `it could not start: ${(e as Error).message}` };
    } finally {
      onEnd?.(m.name);
    }
  };
  const report = async (r: Ended) => {
    const text = "text" in r ? await fitResult({ ...ctx, toolUseId: `${ctx.toolUseId}-${r.name}` }, r.text, MAX_REPORT) : "";
    return `## ${r.name}\n${r.ok ? "" : `DID NOT FINISH: ${r.error || ("stop" in r ? CAUSE[r.stop] : "")}\n`}${text}`.trim();
  };
  try {
    const results = await Promise.all(input.members.map(one));
    const view = board.view();
    const open = view.tasks.filter((t) => t.state !== "done").length;
    const finished = results.filter((r) => r.ok).length;
    return {
      content: [
        `The swarm has ended. ${finished} of ${results.length} members finished${open ? `; ${open} of ${view.tasks.length} tasks are NOT done` : ""}. Check the result against the goal yourself before you tell the person that it is reached.`,
        ...(await Promise.all(results.map(report))),
        `## The board\n${boardText(view, { posts: "Posts", members: false })}`,
      ].join("\n\n"),
      ...(finished ? {} : { isError: true }),
      detail: {
        swarm: board.id,
        members: results.map((r) => ({ name: r.name, ok: r.ok, ...("usage" in r ? { usage: r.usage, toolCalls: r.toolCalls } : {}), ...(r.error ? { error: r.error } : {}) })),
        tasks: view.tasks,
        posts: view.posts,
      },
    };
  } finally {
    board.close();
  }
}

function swarmTool(spawner: Spawner): Tool {
  return {
    name: "Swarm",
    description: `Runs 2 to ${MAX_MEMBERS} agents at the same time on one goal. They share a board with tasks and findings, know each other's names and roles, and can send each other messages. You get every member's report and the board when all have ended.
Use it when the person asks for a swarm or a team, or when the work has parts that touch each other (a server and its page). For parts that have nothing to do with each other, several Agent calls in one answer are enough.
- Give every member different files to change: they work in the same folder.
- Decide what they must agree on (names, formats, paths) yourself, and write it into goal.
- When there are many equal pieces of work, list them in tasks: each is done by the member that claims it first.
- Afterwards check the whole yourself: run the tests, look at the files.`,
    schema: {
      type: "object",
      properties: {
        goal: { type: "string", description: FLAT.goal.about },
        members: {
          type: "array",
          minItems: 2,
          maxItems: MAX_MEMBERS,
          description: "The agents",
          items: { type: "object", properties: Object.fromEntries(Object.entries(MEMBER).map(([k, p]) => [k, { type: p.type, description: p.about }])), required: ["name", "role", "prompt"], additionalProperties: false },
        },
        tasks: { type: "array", items: { type: "string" }, description: "Tasks to put on the board at the start, one line each. Leave it out when each member's prompt says all it has to do." },
        run_in_background: { type: "boolean", description: FLAT.run_in_background.about },
      },
      required: ["goal", "members"],
      additionalProperties: false,
    },
    parse: parseSwarm,
    access: () => ({ kind: "none" }),
    async run(raw, ctx) {
      const input = raw as SwarmInput;
      if (!input.run_in_background) return runSwarm(spawner, input, ctx, ctx.signal);
      const ended = new Set<string>();
      const job = ctx.jobs.start({
        kind: "agent",
        description: `Swarm: ${input.goal.replace(/\s+/g, " ").slice(0, 80)}`,
        toolUseId: ctx.toolUseId,
        run: async (signal) => {
          const o = await runSwarm(spawner, input, ctx, signal, (n) => ended.add(n));
          return { ok: !o.isError, report: String(o.content) };
        },
        output: () => input.members.map((m) => `${m.name}: ${ended.has(m.name) ? "has ended" : "works"}`).join("\n"),
      });
      return {
        content: `The swarm has started in the background (job ${job.id}). Its result comes to you by itself. Board with action "list" shows how far it is. Do not wait for it.${unasked(ctx)}`,
        detail: { status: "async_launched", jobId: job.id },
      };
    },
  };
}

export const swarmTools = (spawner: Spawner): Tool[] => [swarmTool(spawner), boardTool(spawner)];
