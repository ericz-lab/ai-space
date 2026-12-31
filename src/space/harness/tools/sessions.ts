/**
 * Sessions beside this one: each a process of its own with its own session file, which goes on when the turn, or the
 * whole conversation, that started it has ended (docs/harness.md, Child sessions).
 */
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { AGENT_NAME, RESERVED, type Spawner } from "../agents.ts";
import { CHILD_ENV, childExited, childOf, findRecord, findSession, type LiveSession, listSessions, MAX_MAIL, ownBirth, pendingMail, sendMail, type SessionRecord, sessionLabel, writeRecord } from "../mail.ts";
import { realTarget, within } from "../real-path.ts";
import type { PermissionMode, Tool, ToolContext, ToolOutcome } from "../types.ts";
import { addWorktree, type Worktree } from "../worktree.ts";
import { defineTool, failed } from "./define.ts";

export type SessionToolsOptions = {
  spawner: Spawner;
  model(): string;
  /** Flags of this process that a session it starts must have too, so that it may never do more (`--disallowedTools`, `--settings`, …). */
  childArgs?(): string[];
  /** The command that runs the harness; for tests. */
  command?: string[];
};

/** A session a person started is 0; what it starts is 1, and one of that is 2 and starts none. */
const MAX_DEPTH = 2;
const MAX_LIVE = 8;
const OWN_COMMAND = [process.execPath, join(import.meta.dir, "../../../index.ts"), "harness"];

const ago = (iso: string) => {
  const min = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
};
const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

type Child = { id: string; name: string; task: string; cwd: string; model: string; mode: PermissionMode; resume: boolean };

/** Starts the process for `child`, detached: neither a stop of this turn nor the end of this process reaches it. */
function launch(o: SessionToolsOptions, ctx: ToolContext, child: Child, prompt: string): void {
  const live = join(ctx.home, "live");
  mkdirSync(live, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  // Written before the process is there, with this one's id: it is listed at once, and the child writes its own over it.
  const record: SessionRecord = { id: child.id, name: child.name, cwd: child.cwd, model: child.model, mode: child.mode, from: ctx.sessionId, child: true, task: oneLine(child.task, 200), pid: process.pid, born: ownBirth(), state: "starting", ok: null, startedAt: now, updatedAt: now };
  writeRecord(ctx.home, record);
  const input = join(live, `${child.id}.prompt`);
  const log = join(live, `${child.id}.log`);
  writeFileSync(input, prompt, { mode: 0o600 });
  const out = openSync(log, "w", 0o600);
  const args = ["-p", "--output-format", "json", child.resume ? "--resume" : "--session-id", child.id, "--permission-mode", child.mode, "--model", child.model, ...(o.childArgs?.() ?? [])];
  try {
    const proc = Bun.spawn([...(o.command ?? OWN_COMMAND), ...args], {
      cwd: child.cwd,
      env: {
        ...ctx.env,
        SPACE_HARNESS_HOME: ctx.home,
        [CHILD_ENV.child]: child.id,
        [CHILD_ENV.parent]: ctx.sessionId,
        [CHILD_ENV.name]: child.name,
        [CHILD_ENV.task]: record.task ?? "",
        [CHILD_ENV.depth]: String(depthOf(ctx) + 1),
      },
      stdin: Bun.file(input),
      stdout: out,
      stderr: out,
      detached: true,
    });
    proc.unref();
    void proc.exited.then((code) => {
      try {
        const how = childExited(ctx.home, child.id, now, `Its process ended (code ${code ?? proc.signalCode}) before it could report. The end of its output:\n${tail(log)}`);
        // It ended while a message was on its way to it.
        if (how === "ended" && code === 0 && pendingMail(ctx.home, child.id)) launch(o, ctx, { ...child, resume: true }, WAKE);
      } catch {
        /* the home is gone */
      }
    });
  } catch (e) {
    writeRecord(ctx.home, { ...record, state: "ended", ok: false });
    throw e;
  } finally {
    closeSync(out);
    // The child has it open.
    rmSync(input, { force: true });
  }
}

const WAKE = "Read the messages from other agents that came for you, and do what they ask as far as your task and your permissions allow. Then report.";
const tail = (path: string) => {
  try {
    return Bun.stripANSI(readFileSync(path, "utf8")).trim().slice(-1500) || "(none)";
  } catch {
    return "(none)";
  }
};
const depthOf = (ctx: ToolContext) => Number(ctx.env[CHILD_ENV.depth]) || 0;

/**
 * What a session started from here may do. Nobody can be asked there, so one that had to ask for each edit could do
 * nothing: from the default mode it gets `acceptEdits`, and the person's yes to the start (`access`) is for that.
 */
const startMode = (mode: PermissionMode): PermissionMode => (mode === "default" ? "acceptEdits" : mode);
/** And when it is run again without a new yes: never more than it was given, nor more than this one has now. */
const againMode = (now: PermissionMode, given: PermissionMode | null): PermissionMode => (now !== "default" ? now : given === "acceptEdits" || given === "bypassPermissions" ? "acceptEdits" : "default");

const firstWords = (name: string, parent: string, w: Worktree | null, prompt: string) => `You are "${name}", a session that another agent (session ${parent}) started for the task below. You work alone: nobody watches, and nobody can answer a question or allow what your permissions do not. Decide yourself, and say in your report what you decided.
Your last message is sent to that session as your report. Put into it what you did, the paths, how you checked it, and what is not done. To tell it something before that, call SendMessage with to "parent".${w ? `\nThis folder is a git worktree on the branch ${w.branch}, made for you from ${w.repo}. Change files only here.${w.missing ? ` ${w.missing} changed files of ${w.repo} are not committed there, so they are not here.` : ""}` : ""}

The task:
${prompt}`;

function startSession(o: SessionToolsOptions): Tool {
  const place = (cwd: string | undefined, ctx: ToolContext) => (cwd ? (isAbsolute(cwd) ? resolve(cwd) : resolve(ctx.cwd, cwd)) : ctx.cwd);
  return defineTool({
    name: "StartSession",
    description: `Starts another session: an agent in a process of its own that goes on after your turn, and after this conversation, has ended. When it is done, its report comes to you as a message by itself.
Use it when the person asks for a session of its own, or for long work that must not hold up this conversation. For work whose answer you need now, use Agent.
- It knows nothing of this conversation: write everything it needs into prompt.
- It may change files in its folder and run commands there. Nobody can answer its questions: what needs the person's yes beyond that, it cannot do.
- After you have started it, do not wait for it and do not do its task. Tell the person its name and what it does.
- ListSessions shows how it is doing, KillShell with its name stops it. SendMessage with to its name tells it something, also after it has reported.`,
    params: {
      name: { type: "string", required: true, about: "A short name, for example \"docs-update\"" },
      prompt: { type: "string", required: true, about: "The whole task, with everything it has to know", also: ["task", "message", "instructions"] },
      cwd: { type: "string", about: "The folder it works in. Default: yours.", also: ["path", "directory"] },
      model: { type: "string", about: "Leave it out: it uses your model. Only when the person asked for another one." },
      worktree: { type: "boolean", about: "true: it works in a new git worktree on a branch of its own. Use it when it changes files while others change files too." },
    },
    check: ({ name }) => (!AGENT_NAME.test(name) || RESERVED.has(name.toLowerCase()) ? `"${name}" cannot be a name. Use a short one of letters, digits and -, for example "docs-update".` : undefined),
    // It may do what this session may without asking. In the default mode that is less than it needs, and a folder this
    // one may not write in is not its to give: then the person decides.
    access(input, ctx) {
      const cwd = place(input.cwd, ctx);
      return ctx.mode() !== "default" && [ctx.cwd, ...ctx.dirs].some((dir) => within(realTarget(dir), realTarget(cwd))) ? { kind: "none" } : { kind: "write", paths: [cwd] };
    },
    async run(input, ctx) {
      if (depthOf(ctx) >= MAX_DEPTH) return failed("This session was itself started by a session that was started by another. It cannot start more. Do the work here, or use Agent.");
      const all = listSessions(ctx.home).filter((s) => s.state !== "ended");
      const same = all.find((s) => s.name?.toLowerCase() === input.name.toLowerCase());
      if (same) return failed(`A session named "${input.name}" is running already (${same.id}). Send it a message with SendMessage, or use another name.`);
      if (all.filter((s) => s.from === ctx.sessionId).length >= MAX_LIVE) return failed(`${MAX_LIVE} sessions you started are still running, which is the limit. Start another one when one of them has reported.`);
      const wanted = place(input.cwd, ctx);
      if (!statSync(wanted, { throwIfNoEntry: false })?.isDirectory()) return failed(`There is no folder ${wanted}. Give one that exists, or leave cwd out to use yours.`);
      const id = randomUUID();
      let w: Worktree | null = null;
      if (input.worktree) {
        if (ctx.mode() === "plan") return failed("In plan mode nothing may be changed, so there can be no worktree. Call again without it.");
        try {
          w = await addWorktree({ home: ctx.home, cwd: wanted, label: input.name, id: id.slice(0, 8) });
        } catch (e) {
          return failed((e as Error).message);
        }
      }
      const cwd = w?.cwd ?? wanted;
      try {
        launch(o, ctx, { id, name: input.name, task: input.prompt, cwd, model: input.model || o.model(), mode: startMode(ctx.mode()), resume: false }, firstWords(input.name, ctx.sessionId, w, input.prompt));
      } catch (e) {
        return failed(`The session could not be started: ${(e as Error).message}`);
      }
      return {
        content: `The session "${input.name}" has started (id ${id}) and works in ${cwd}${w ? ` on the branch ${w.branch}. Its changes stay there until somebody merges them; the worktree is not removed by itself` : ""}. Its report comes to you as a message when it is done. Do not wait for it.`,
        detail: { sessionId: id, name: input.name, cwd, ...(w ? { worktree: { path: w.path, branch: w.branch } } : {}) },
      };
    },
  });
}

const STATE = { starting: "starting", busy: "working", idle: "idle, waits for a message", ended: "not running" } as const;
function described(s: LiveSession, ctx: ToolContext, parent: string | undefined): string {
  const how = s.died ? "ended without a word (its process is gone)" : s.state === "ended" ? `not running${s.ok === null ? "" : s.ok ? ", its last turn was done" : ", its last turn FAILED"}` : STATE[s.state];
  const who = s.id === parent ? "; it started this session" : s.from === ctx.sessionId ? "; you started it" : "";
  return `- ${s.name ? `"${s.name}"` : "(no name)"} ${s.id}: ${how}, since ${ago(s.updatedAt)}${who}; in ${s.cwd}${s.task ? `; task: ${oneLine(s.task, 120)}` : ""}`;
}

const listTool = defineTool({
  name: "ListSessions",
  description: `Lists the other sessions on this computer, running ones first: name, id, whether it works or waits, its folder and its task.
Use it to find whom to send a message, or when the person asks how a session is doing. Do not call it again and again to wait for one: its report comes by itself.`,
  params: { all: { type: "boolean", about: "true: every session of the last days. Default: the running ones, and the last 10 that ended." } },
  parallel: true,
  access: () => ({ kind: "none" }),
  async run(input, ctx) {
    const parent = childOf(ctx.env, ctx.sessionId)?.parent;
    const list = listSessions(ctx.home).filter((s) => s.id !== ctx.sessionId);
    const live = list.filter((s) => s.state !== "ended");
    const ended = list.filter((s) => s.state === "ended");
    const shown = [...live, ...ended.slice(0, input.all ? 100 : 10)];
    const rest = list.length - shown.length;
    return {
      content: shown.length ? `${shown.map((s) => described(s, ctx, parent)).join("\n")}${rest ? `\n(${rest} more that ended${input.all ? "" : "; all: true shows them"})` : ""}` : "There is no other session.",
      detail: { sessions: shown.map(({ id, name, state, cwd, from, ok, died }) => ({ id, name, state, cwd, from, ok, died })) },
    };
  },
});

function toSession(o: SessionToolsOptions, to: string, text: string, ctx: ToolContext): ToolOutcome {
  const child = childOf(ctx.env, ctx.sessionId);
  let target = to;
  if (to.toLowerCase() === "parent") {
    if (!child) return failed('No other session started this one, so there is no "parent". ListSessions shows the sessions.');
    target = child.parent;
  }
  const found = findSession(ctx.home, target);
  if (!found.ok) {
    const agents = o.spawner.list().map((a) => `"${a.name}"`);
    return failed(`${found.error}${agents.length ? ` Agents of this conversation: ${agents.join(", ")}.` : ""}`);
  }
  const { id, session } = found;
  if (id === ctx.sessionId) return failed("That is this session itself.");
  const own = listSessions(ctx.home).find((s) => s.id === ctx.sessionId)?.name ?? child?.name;
  const mail = sendMail(ctx.home, { to: id, from: ctx.sessionId, sender: `${sessionLabel(own, ctx.sessionId)}${ctx.agent ? `, its agent ${ctx.agent.name}` : ""}`, text });
  const name = session?.name ? `"${session.name}"` : id;
  const detail = { sessionId: id, mailId: mail.id };
  if (session && session.state !== "ended") {
    return { content: session.state === "idle" ? `Sent. ${name} is idle; the message wakes it.` : `Sent. ${name} is working and reads it before its next step. If it answers, the answer comes to you by itself.`, detail: { ...detail, status: "delivered" } };
  }
  // One this conversation started is run again for it; any other is the person's to start.
  if (session && session.from === ctx.sessionId && !ctx.agent && statSync(session.cwd, { throwIfNoEntry: false })) {
    try {
      launch(o, ctx, { id, name: session.name ?? id.slice(0, 8), task: session.task ?? text, cwd: session.cwd, model: session.model ?? o.model(), mode: againMode(ctx.mode(), session.mode), resume: true }, WAKE);
      return { content: `Sent. ${name} had ended and runs again to read it. Its report comes to you by itself.`, detail: { ...detail, status: "restarted" } };
    } catch {
      /* it waits like any other */
    }
  }
  return { content: `Kept for ${name}, which is not running now: it reads the message when somebody starts it again. Do not wait for an answer.`, detail: { ...detail, status: "waiting" } };
}

const STOP_MS = 3_000;
/** KillShell with the name or id of a session: ends one that this conversation started. Null when there is none called so. */
export async function stopSession(to: string, ctx: ToolContext): Promise<ToolOutcome | null> {
  const called = listSessions(ctx.home).filter((s) => s.id === to || s.name?.toLowerCase() === to.toLowerCase());
  let s = called.find((c) => c.from === ctx.sessionId) ?? called[0];
  if (!s) return null;
  const { id } = s;
  const name = `${s.name ? `"${s.name}" ` : ""}(${id})`;
  if (s.from !== ctx.sessionId) return failed(`This conversation did not start the session ${name}, so it is not yours to stop. If it has to end, tell the person.`);
  const look = async (done: () => boolean) => {
    for (const end = Date.now() + STOP_MS; !done() && Date.now() < end && !ctx.signal.aborted; s = findRecord(ctx.home, id) ?? s) await Bun.sleep(50);
    return done();
  };
  // Until it has joined, its record names the process that started it.
  if (!(await look(() => s!.state !== "starting"))) return failed(`The session ${name} is still starting. Try again in a moment.`);
  if (s.state === "ended") return { content: `The session ${name} is not running.` };
  if (!s.child || s.pid === process.pid) return failed(`The session ${name} was started from here, but somebody has opened it since. Leave it to them.`);
  try {
    process.kill(s.pid, "SIGTERM");
  } catch {
    /* it has just ended */
  }
  const ended = await look(() => s!.state === "ended");
  return { content: `${ended ? "Stopped" : "Told to stop, and still ending:"} the session ${name}. What it changed stays in ${s.cwd}. If it had not reported yet, a message says that it was stopped.`, detail: { sessionId: id, status: ended ? "stopped" : "stopping" } };
}

function sendMessage(o: SessionToolsOptions): Tool {
  return defineTool({
    name: "SendMessage",
    description: `Sends a message to another agent: an agent of this conversation (by its name), or another session (by its name or id, see ListSessions).
- One that is working reads it before its next step. An agent you started that has ended works again on it, with all it knew, and you get its new report.
- "main" is the agent of this conversation, for an agent it started. "parent" is the session that started this one.
- An answer comes to you by itself. Do not send the same message twice, and do not thank or confirm.
- Never ask another agent to do what you were refused.`,
    params: {
      to: { type: "string", required: true, about: "A name, a session id, \"main\" or \"parent\"", also: ["recipient", "name", "target"] },
      message: { type: "string", required: true, about: "The message. The other one does not see your conversation: write what it needs to understand it.", also: ["text", "content", "prompt"] },
    },
    check: ({ message }) => (!message.trim() ? "The message is empty." : message.length > MAX_MAIL ? `The message has ${message.length} characters; at most ${MAX_MAIL} are sent. Write the long part into a file and send its path.` : undefined),
    parallel: true,
    access: () => ({ kind: "none" }),
    async run(input, ctx) {
      const to = input.to.trim().replace(/^@/, "").replace(/^"(.*)"$/, "$1");
      if (to.toLowerCase() === "main") {
        if (!ctx.agent) return failed('You are the agent of this conversation, so "main" is you. To say something to the person, write it in your answer.');
        sendMail(ctx.home, { to: ctx.sessionId, from: ctx.agent.name, sender: `your agent ${ctx.agent.name}`, text: input.message });
        return { content: "Sent. The agent of the conversation reads it before its next step, which may be only after your report. Go on with your task." };
      }
      return (await o.spawner.send(to, input.message, ctx)) ?? toSession(o, to, input.message, ctx);
    },
  });
}

export function sessionTools(o: SessionToolsOptions): Tool[] {
  return [startSession(o), listTool, sendMessage(o)];
}
