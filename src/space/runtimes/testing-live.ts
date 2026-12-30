import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isLong, playLong } from "./testing-long.ts";
import { claudeProjectDir, claudeTranscriptPath } from "./transcripts.ts";

/**
 * Stand-ins for the two live chat protocols (docs/runtimes.md#live-chat), for tests:
 * `claude -p --input-format stream-json … --permission-prompt-tool stdio` and `codex app-server`.
 * The first argument picks which (`claude` or `codex`); the rest are the CLI's own arguments.
 *
 * What a user message asks for (both):
 *   `approve:<command>`  the agent wants to run the command: an approval request, then the outcome
 *   `file:<text>`        the agent wants to write the text (`\n` in it: a new line) to notes.txt: an approval request, then the outcome
 *   `connector:<tool>`   Codex: a connector's tool that needs approval, as 0.175 asks (an elicitation);
 *                        `connector-form:<question>` is one the connector asks by itself
 *   `ask:<question>`     the agent asks the question with the options `A` and `B`, then says
 *                        `answered <answers as JSON>` or `skipped`
 *   `wait`               a long step: the turn waits for a steered message (answered with
 *                        `heard: <text>`) or a stop; Claude: a steered `keep:<text>` is heard
 *                        and the turn goes on waiting
 *   `long:<rounds>:<ms>[:child]`  a long turn at that pace, its words streamed, with calls, a
 *                        closing answer longer than a phone's screen and, asked for, a child
 *                        (testing-long.ts); messages added to it are read when a call ends
 *   `/compact …`         the conversation is compacted, as each CLI tells it; Codex's own is `thread/compact/start`,
 *                        which waits for a stop while FAKE_LIVE_COMPACT=hold; Claude's takes FAKE_LIVE_COMPACT_MS
 *                        and fails for the words `fail:<why>`
 *   `retry` / `retry:<ms>` the model service fails twice and is asked again, for that long, then answers
 *   `huge`               starts an event line over live chat's limit and never ends it or the turn
 *   anything else        `echo: <text> [pid <pid>]`, so a test can tell whether a process was reused
 * Both read these from the message's last line, so a message under a header line (an order's, a delegation's) asks too.
 *
 * Claude only (docs/runtimes.md#background-work):
 *   `pick:<a> | <b>`     the reply ends with a question and those answers to press (agents/choices.ts)
 *   `bg:<n>`             starts a background Bash job, takes in a Monitor report mid-turn and ends
 *                        the turn; then, by itself, an empty turn and `n` turns answering reports
 *                        (`woke <i>`), the last one after the job ended
 *   the model `refused`  is refused as the CLI refuses one it cannot use: by `set_model`, and in the
 *                        result of a turn of a process started with it
 *   `fixture:<path>`     plays a recorded stdout (one event per line) instead of answering
 *
 * Claude only, for the Develop page's checkpoints and rewind (docs/develop.md#checkpoints-and-rewind):
 *   `write:<path>=<text>` writes the file (relative to the working directory) as a Write tool call
 *   `rm:<path>`           removes it, as a Bash call
 *   with FAKE_LIVE_TRANSCRIPT=1 it keeps a transcript as Claude Code does (`~/.claude/projects/…`,
 *   a uuid and a timestamp per line); a fork copies the original's, up to `--resume-session-at`
 *   when given, so a rewound conversation goes on from the earlier message
 *   `work` / `work:<file>` a developer's turn, a step every FAKE_LIVE_PACE ms (default 1200): a to-do
 *                        list, a Read, a Bash, then an edit of the file (README.md by default) that
 *                        really changes it in the working directory, asked for first in the default
 *                        permission mode (with a rule to keep for the session), the to-dos done, a
 *                        rate limit warning and a result line with usage, cost and the context
 *                        window; a message sent meanwhile is heard (`heard: <text>`) and the work goes on
 *   `tasks` / `tasks:<file>` the same turn, its list written with the Task tools (TaskCreate, TaskUpdate)
 *
 * For a manual look at a Server (docs/develop.md#integration-pass), opt-in through the environment:
 *   FAKE_LIVE_SESSION=unique  each new conversation gets an id of its own (a UUID); Codex's turns too
 *   FAKE_LIVE_RECORD=1        the conversation is also written where Claude Code keeps it
 *                             (~/.claude/projects/<dir>/<id>.jsonl), so its transcript reads back (a
 *                             message added to a `work` turn as a `queued_command` attachment);
 *                             for Codex, a rollout under $CODEX_HOME/sessions/ in 0.167's shape
 *                             (`session_meta`, `task_started` and `turn_context` with the turn id, the
 *                             messages, `task_complete`), a fork's a copy through `lastTurnId`
 *
 * Codex: `config` answers with the configuration its thread was started with.
 * `thread/fork` with `lastTurnId` answers the fork's first turn with `[through <id>]`.
 *
 * Asked `--version`, `claude auth status` or `codex login status` (the health probe), it answers as
 * a signed-in CLI, so a Server whose runtime is this stand-in offers its models: the panel's
 * regression suite (`bun run e2e`, docs/testing.md#panel-regression-suite) runs on one.
 */

export function fakeLiveBin(which: "claude" | "codex"): string[] {
  return [process.execPath, import.meta.path, which];
}

type Json = Record<string, unknown>;
/** The start of an event line longer than live chat reads (`MAX_EVENT_LINE`), never ended. */
const HUGE_LINE = `{"type":"assistant","padding":"${"x".repeat(8_500_000)}`;
/** Lines held for one write, while set. */
let batch: string[] | null = null;
/** Where the conversation is recorded (FAKE_LIVE_RECORD), once its id is known. */
let recordPath: string | null = null;
const record = (m: unknown) => {
  const ev = m as Json;
  if (!recordPath || (ev.type !== "user" && ev.type !== "assistant" && ev.subtype !== "compact_boundary")) return;
  const { isReplay: _replay, isSynthetic: summary, compact_metadata: compact, ...rest } = ev;
  // On disk the CLI writes three things its own way.
  const c = compact as Json | undefined;
  const said = (ev.message as Json | undefined)?.content;
  const command = ev.type === "user" && typeof said === "string" ? /^\/compact\s*([\s\S]*)$/.exec(said) : null;
  const line = { ...rest, ...(command ? { message: { role: "user", content: `<command-name>/compact</command-name>\n<command-args>${command[1]}</command-args>` } } : {}), ...(summary ? { isCompactSummary: true } : {}), ...(c ? { compactMetadata: { trigger: c.trigger, preTokens: c.pre_tokens } } : {}) };
  appendFileSync(recordPath, JSON.stringify({ ...line, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd: process.cwd() }) + "\n");
};
/** A message added to a running turn, recorded as Claude Code 2.1.340 records one: a `queued_command` attachment after the call's result. */
const recordQueued = (prompt: string) => {
  if (recordPath) appendFileSync(recordPath, JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt, commandMode: "prompt" }, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd: process.cwd() }) + "\n");
};
const out = (m: unknown, recorded = true) => {
  if (recorded) record(m);
  return batch ? batch.push(JSON.stringify(m) + "\n") : process.stdout.write(JSON.stringify(m) + "\n");
};

async function* lines(): AsyncGenerator<Json> {
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const r = await reader.read();
    if (r.done) return;
    rest += decoder.decode(r.value, { stream: true });
    let nl: number;
    while ((nl = rest.indexOf("\n")) >= 0) {
      const line = rest.slice(0, nl).trim();
      rest = rest.slice(nl + 1);
      if (line) yield JSON.parse(line);
    }
  }
}

async function claude(args: string[]): Promise<void> {
  // A new conversation's id: `live-session`, or FAKE_LIVE_SESSION for a manual look with several conversations.
  // A fork (`--fork-session`) runs under a new id: the copied one's with `-fork`.
  const resumed = args.includes("--resume") ? args[args.indexOf("--resume") + 1]! : undefined;
  const fresh = process.env.FAKE_LIVE_SESSION === "unique" ? crypto.randomUUID() : process.env.FAKE_LIVE_SESSION || "live-session";
  const sid = resumed ? (args.includes("--fork-session") ? `${resumed}-fork` : resumed) : fresh;
  if (process.env.FAKE_LIVE_RECORD === "1" && !args.includes("--no-session-persistence")) {
    const dir = join(homedir(), ".claude", "projects", claudeProjectDir(realpathSync(process.cwd())));
    mkdirSync(dir, { recursive: true });
    recordPath = join(dir, `${sid}.jsonl`);
  }
  let model = args.includes("--model") ? args[args.indexOf("--model") + 1]! : "default";
  let mode = args[args.indexOf("--permission-mode") + 1]!;
  const startedFull = mode === "bypassPermissions" || args.some((a) => /^--(allow-)?dangerously-skip-permissions$/.test(a));
  let effort = args.includes("--effort") ? args[args.indexOf("--effort") + 1]! : "default";
  // A transcript as Claude Code keeps one, when asked; a fork starts from a copy of the original's.
  const keep = process.env.FAKE_LIVE_TRANSCRIPT === "1";
  const file = keep ? claudeTranscriptPath(process.cwd(), sid, homedir()) : "";
  let lastUuid: string | null = null;
  if (keep && resumed && sid !== resumed && !existsSync(file)) {
    const at = args.includes("--resume-session-at") ? args[args.indexOf("--resume-session-at") + 1]! : null;
    const from = claudeTranscriptPath(process.cwd(), resumed, homedir());
    const lines = existsSync(from) ? readFileSync(from, "utf8").split("\n").filter(Boolean) : [];
    const end = at ? lines.findIndex((l) => (JSON.parse(l) as Json).uuid === at) : lines.length - 1;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, lines.slice(0, end + 1).map((l) => `${l}\n`).join(""));
  }
  const log = (line: Json) => {
    if (!keep) return;
    const uuid = crypto.randomUUID();
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ ...line, uuid, parentUuid: lastUuid, sessionId: sid, timestamp: new Date().toISOString(), isSidechain: false })}\n`);
    lastUuid = uuid;
  };
  // The running turn: what it waits for next.
  let turn: { waiting: "approval" | "question" | "steer" | "late" | "work" | "long" | null; command?: string } | null = null;
  // A `work` turn's pending approval: the answer it waits for.
  const pending: { answer: ((r: { behavior: string; updatedPermissions?: unknown[] }) => void) | null } = { answer: null };
  // The process's running cost, as the CLI's `total_cost_usd` is.
  let spent = 0;
  // The result carries the turn's last words, as the CLI's does.
  let lastSaid = "";
  const text = (t: string) => {
    lastSaid = t;
    out({ type: "assistant", message: { content: [{ type: "text", text: t }] }, session_id: sid });
    log({ type: "assistant", message: { role: "assistant", model: model === "default" ? "stand-in" : model, content: [{ type: "text", text: t }] } });
  };
  const result = (isError = false) => {
    out({ type: "result", subtype: isError ? "error_during_execution" : "success", is_error: isError, result: isError ? "" : lastSaid || "ok", session_id: sid });
    lastSaid = "";
    turn = null;
  };
  /** A developer's turn (`work`), a step at a time; it stops when the turn is interrupted. */
  const work = async (mine: { waiting: "work" }, file: string, tasks: boolean) => {
    const pace = Number(process.env.FAKE_LIVE_PACE ?? 1200);
    calls = 0;
    began = Date.now();
    const live = () => turn === mine;
    const step = async () => {
      await Bun.sleep(pace);
      hear();
      return live();
    };
    const usage = () => ({ input_tokens: 6, cache_read_input_tokens: 12_000 + 1500 * ++calls, cache_creation_input_tokens: 800, output_tokens: 120 });
    const call = (id: string, name: string, input: Json) => out({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [{ type: "tool_use", id, name, input }], usage: usage() }, session_id: sid });
    const done = (id: string, content: string, extra?: Json, isError = false) => out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] }, ...(extra ? { tool_use_result: extra, toolUseResult: extra } : {}), session_id: sid });
    const asked = (id: string, tool: string, input: Json, rule: string) =>
      new Promise<{ behavior: string; updatedPermissions?: unknown[] }>((resolve) => {
        pending.answer = resolve;
        out({ type: "control_request", request_id: `perm-${id}`, request: { subtype: "can_use_tool", tool_name: tool, input, tool_use_id: id, description: `${tool} ${rule}`, permission_suggestions: [{ type: "addRules", rules: [{ toolName: tool, ruleContent: rule }], behavior: "allow", destination: "session" }] } });
      });
    const n = Date.now().toString(36);
    const plan = ["Read the project", "Look at the files", `Change ${file}`];
    /** The list with `k` of its steps done and the next one begun. */
    const list = (k: number) => {
      const id = `todo${k}-${n}`;
      if (!tasks) {
        call(id, "TodoWrite", { todos: plan.map((content, i) => ({ content, activeForm: content, status: i < k ? "completed" : i === k ? "in_progress" : "pending" })) });
        return done(id, "Todos have been modified successfully.");
      }
      if (k === 0) for (const [i, subject] of plan.entries()) {
        call(`${id}-${i}`, "TaskCreate", { subject, description: subject });
        done(`${id}-${i}`, `Task #${i + 1} created successfully: ${subject}`, { task: { id: String(i + 1), subject, description: subject } });
      }
      for (const [taskId, status] of [[k, "completed"], [k + 1, "in_progress"]] as const) {
        if (!plan[taskId - 1]) continue;
        call(`${id}-${status}`, "TaskUpdate", { taskId: String(taskId), status });
        done(`${id}-${status}`, `Updated task #${taskId} status`, { success: true, taskId: String(taskId), updatedFields: ["status"] });
      }
    };
    out({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [{ type: "thinking", thinking: "Plan the change, then make it." }], usage: usage() }, session_id: sid });
    if (!(await step())) return;
    list(0);
    if (!(await step())) return;
    const path = join(process.cwd(), file);
    const before = (await Bun.file(path).exists()) ? await Bun.file(path).text() : null;
    call(`read-${n}`, "Read", { file_path: path });
    done(`read-${n}`, before ?? "File does not exist.", before === null ? undefined : { type: "text", file: { numLines: before.split("\n").length, startLine: 1, totalLines: before.split("\n").length } }, before === null);
    if (!(await step())) return;
    list(1);
    call(`ls-${n}`, "Bash", { command: "ls", description: "List the files" });
    if (!(await step())) return;
    done(`ls-${n}`, (await Array.fromAsync(new Bun.Glob("*").scan({ cwd: process.cwd(), onlyFiles: false }))).sort().join("\n"));
    list(2);
    const stamp = `Changed by the stand-in, turn ${n}.`;
    const lines = (before ?? "").replace(/\n$/, "").split("\n");
    const last = lines.filter((l) => l.trim()).at(-1);
    const edit = before !== null && last !== undefined;
    const input: Json = edit ? { file_path: path, old_string: last, new_string: `${last}\n${stamp}` } : { file_path: path, content: `${stamp}\n` };
    const tool = edit ? "Edit" : "Write";
    call(`edit-${n}`, tool, input);
    if (mode === "plan") {
      done(`edit-${n}`, "Plan mode: not changed.", undefined, true);
      text(`Plan: change ${file} (plan mode, nothing written).`);
    } else {
      if (mode === "default") {
        const r = await asked(`edit-${n}`, tool, input, file);
        if (!live()) return;
        if (r.behavior !== "allow") {
          done(`edit-${n}`, "The person denied it.", undefined, true);
          text("Not changed: denied.");
          return finish();
        }
      } else if (!(await step())) return;
      const after = edit ? before!.replace(last!, `${last}\n${stamp}`) : `${stamp}\n`;
      await Bun.write(path, after);
      const at = edit ? lines.lastIndexOf(last!) + 1 : 1;
      const patch = edit ? [{ oldStart: at, oldLines: 1, newStart: at, newLines: 2, lines: [` ${last}`, `+${stamp}`] }] : [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [`+${stamp}`] }];
      done(`edit-${n}`, `The file ${path} has been updated.`, { type: edit ? "update" : "create", filePath: path, structuredPatch: patch });
      list(3);
      text(`Changed ${file}: added one line. Not verified: nothing was run.`);
    }
    finish();
  };
  /** The messages added to a `work` turn, read at its next step. */
  const held: { m: Json; said: string }[] = [];
  const long = async (mine: { waiting: "long" }, asks: string) => {
    const whole = await playLong(asks, {
      delta: (t) => out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: t } }, session_id: sid }),
      said: text,
      call: (id, command) => out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] }, session_id: sid }),
      result: (id, _command, output) => out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: output }] }, session_id: sid }),
      hear: () => {
        for (const { m, said } of held.splice(0)) {
          recordQueued(said);
          out({ ...m, session_id: sid, isReplay: true }, false);
        }
      },
      going: () => turn === mine,
    });
    if (whole) result();
  };
  const hear = () => {
    for (const { m, said } of held.splice(0)) {
      recordQueued(said);
      out({ ...m, session_id: sid, isReplay: true }, false);
      text(`heard: ${said}`);
    }
  };
  const finish = () => {
    hear();
    const u = { input_tokens: 6 * calls, cache_read_input_tokens: 12_000 * calls, cache_creation_input_tokens: 800, output_tokens: 120 * calls };
    // As the CLI's: the cost and `modelUsage` are the process's running totals, `usage` the turn's own.
    spent += 0.0123 * calls;
    sums.in += u.input_tokens;
    sums.out += u.output_tokens;
    sums.read += u.cache_read_input_tokens;
    sums.written += u.cache_creation_input_tokens;
    out({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: Math.floor(Date.now() / 1000) + 3 * 3600, rateLimitType: "five_hour", utilization: 0.82 }, session_id: sid });
    out({ type: "result", subtype: "success", is_error: false, duration_ms: Date.now() - began, num_turns: calls, result: lastSaid || "ok", session_id: sid, usage: u, total_cost_usd: spent, modelUsage: { "claude-sonnet-5-5": { inputTokens: sums.in, outputTokens: sums.out, cacheReadInputTokens: sums.read, cacheCreationInputTokens: sums.written, costUSD: spent, contextWindow: 200_000 } } });
    lastSaid = "";
    turn = null;
  };
  let calls = 0;
  let began = 0;
  const sums = { in: 0, out: 0, read: 0, written: 0 };
  // A side question's turn is not live: its message is on stdin as plain text. Other one-shot calls (a title) get no answer.
  const oneShot = async function* (): AsyncGenerator<Json> {
    yield { type: "user", message: { role: "user", content: await new Response(Bun.stdin.stream()).text() } };
  };
  for await (const m of args.includes("--fork-session") && !args.includes("--input-format") ? oneShot() : lines()) {
    if (m.type === "control_request") {
      const req = m.request as Json;
      // As Claude Code 2.1.358 answers: full permission only in a process started with it.
      const refused = req.subtype === "set_permission_mode" && req.mode === "bypassPermissions" && !startedFull ? "Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions"
        : req.subtype === "set_model" && req.model === "refused" ? "Unable to validate model: refused" : null;
      if (refused) {
        out({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: refused } });
        continue;
      }
      if (req.subtype === "set_model") model = String(req.model);
      if (req.subtype === "set_permission_mode") mode = String(req.mode);
      if (req.subtype === "apply_flag_settings") effort = String((req.settings as Json).effortLevel ?? "default");
      // `initialize` names the slash commands and skills, as the CLI's answer does (and more the adapter leaves out).
      const response = req.subtype === "initialize" ? { commands: [{ name: "compact", description: "Clear conversation history but keep a summary in context", argumentHint: "<optional custom summarization instructions>" }, { name: "review", description: "Review a pull request", argumentHint: "" }, { name: "__hidden", description: "", argumentHint: "" }], account: { email: "someone@example.com" } } : {};
      out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
      if (req.subtype === "interrupt" && turn) {
        hear();
        pending.answer?.({ behavior: "deny" });
        pending.answer = null;
        out({ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] }, session_id: sid });
        result(true);
      }
      continue;
    }
    if (m.type === "control_response" && pending.answer) {
      const settle = pending.answer;
      pending.answer = null;
      settle((m.response as Json).response as { behavior: string });
      continue;
    }
    if (m.type === "control_response") {
      const r = (m.response as Json).response as { behavior: string; updatedInput?: { command?: string; answers?: unknown }; message?: string; updatedPermissions?: { destination?: string }[] };
      if (turn?.waiting === "question") {
        text(r.behavior === "allow" ? `answered ${JSON.stringify(r.updatedInput?.answers)}` : "skipped");
        result();
        continue;
      }
      if (!turn || turn.waiting !== "approval") continue;
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", is_error: r.behavior !== "allow", content: r.behavior === "allow" ? `ran ${r.updatedInput?.command}` : String(r.message) }] }, session_id: sid });
      // "Allow for this session": the suggested rules come back, each kept to the session.
      text(`done ${r.behavior}${r.updatedPermissions ? ` for ${r.updatedPermissions.map((p) => p.destination).join(",")}` : ""}`);
      result();
      continue;
    }
    if (m.type !== "user") continue;
    const content = (m.message as { content: unknown }).content;
    const said = typeof content === "string" ? content : (content as { type: string; text?: string }[]).map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join(" ");
    if (said.startsWith("fixture:")) {
      // The recording replays the turn's own message itself; a pause after each result lets the
      // turns the CLI starts by itself come after the turn's end, as they do.
      for (const line of (await Bun.file(said.slice("fixture:".length)).text()).split("\n")) {
        if (!line.trim()) continue;
        process.stdout.write(line + "\n");
        if (JSON.parse(line).type === "result") await Bun.sleep(5);
      }
      continue;
    }
    if (turn?.waiting === "work" || turn?.waiting === "long") {
      // As the CLI does: read once the running call ends, then replayed and recorded.
      held.push({ m, said });
      continue;
    }
    if (turn?.waiting === "late") {
      // Read too late for the turn, which ends first: the CLI answers it in a turn of its own.
      text("the first answer");
      result();
      out({ ...m, session_id: sid, isReplay: true });
      text(`heard: ${said}`);
      result();
      continue;
    }
    out({ ...m, session_id: sid, isReplay: true });
    if (turn?.waiting === "steer") {
      text(`heard: ${said}`);
      // `keep:` hears the message and goes on waiting, as a turn that takes it in and works on.
      if (!said.startsWith("keep:")) result();
      continue;
    }
    out({ type: "system", subtype: "init", session_id: sid, model, permissionMode: mode });
    log({ type: "user", message: { role: "user", content: said } });
    // What the message asks for is its last line: a message under a header line (an order's) asks too.
    const asks = said.slice(said.lastIndexOf("\n") + 1).replace(/( \[image\])+$/, "");
    if (model === "refused") {
      out({ type: "result", subtype: "success", is_error: true, result: "There's an issue with the selected model (refused). It may not exist or you may not have access to it.", session_id: sid });
      continue;
    }
    if (asks.startsWith("write:") || asks.startsWith("rm:")) {
      // A file written or removed in the working directory, as the agent's tools would.
      turn = { waiting: null };
      const write = asks.startsWith("write:");
      const spec = asks.slice(write ? "write:".length : "rm:".length);
      const [path, body] = write ? [spec.slice(0, spec.indexOf("=")), spec.slice(spec.indexOf("=") + 1)] : [spec, ""];
      const input = write ? { file_path: join(process.cwd(), path), content: `${body}\n` } : { command: `rm ${path}` };
      const id = `tool-${crypto.randomUUID().slice(0, 8)}`;
      const use = { type: "assistant", message: { content: [{ type: "tool_use", id, name: write ? "Write" : "Bash", input }] }, session_id: sid };
      out(use);
      log({ ...use, message: { role: "assistant", model: "stand-in", ...use.message } });
      if (write) {
        mkdirSync(dirname(join(process.cwd(), path)), { recursive: true });
        writeFileSync(join(process.cwd(), path), `${body}\n`);
      } else rmSync(join(process.cwd(), path), { force: true });
      const done = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: write ? `wrote ${path}` : "" }] }, session_id: sid };
      out(done);
      log({ ...done, message: { role: "user", ...done.message } });
      text(write ? `wrote ${path}` : `removed ${path}`);
      result();
    } else if (asks.startsWith("approve:")) {
      const command = asks.slice("approve:".length);
      turn = { waiting: "approval", command };
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command } }] }, session_id: sid });
      out({ type: "control_request", request_id: "perm-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command }, description: "Run it", permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: command }], behavior: "allow", destination: "localSettings" }] } });
    } else if (asks.startsWith("file:")) {
      const input = { file_path: "notes.txt", content: asks.slice("file:".length).replaceAll("\\n", "\n") };
      turn = { waiting: "approval", command: input.content };
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1", name: "Write", input }] }, session_id: sid });
      out({ type: "control_request", request_id: "perm-1", request: { subtype: "can_use_tool", tool_name: "Write", input } });
    } else if (asks.startsWith("ask:")) {
      turn = { waiting: "question" };
      const input = { questions: [{ question: asks.slice("ask:".length), header: "Pick", options: [{ label: "A", description: "the first" }, { label: "B", description: "" }], multiSelect: false }] };
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1", name: "AskUserQuestion", input }] }, session_id: sid });
      // The CLI asks the host for this tool in every permission mode.
      out({ type: "control_request", request_id: "perm-1", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input, requires_user_interaction: true } });
    } else if (asks === "retry" || asks.startsWith("retry:")) {
      // As Claude Code 2.1.358 says it, seen against a service that answers 529.
      const failed = (attempt: number, more: Json) => out({ type: "system", subtype: "api_retry", attempt, max_retries: 10, retry_delay_ms: 535, ...more, session_id: sid });
      failed(1, { error_status: 529, error: "overloaded" });
      await Bun.sleep(Number(asks.slice("retry:".length)) / 2);
      failed(2, { error_status: null, error: "unknown" });
      await Bun.sleep(Number(asks.slice("retry:".length)) / 2);
      text("answered");
      result();
    } else if (said.startsWith("/compact")) {
      out({ type: "system", subtype: "status", status: "compacting", session_id: sid });
      await Bun.sleep(Number(process.env.FAKE_LIVE_COMPACT_MS ?? 0));
      const why = /^\/compact fail:(.*)/.exec(said)?.[1];
      if (why !== undefined) {
        out({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: why, session_id: sid });
        out({ type: "result", subtype: "success", is_error: false, result: "", session_id: sid });
        continue;
      }
      out({ type: "system", subtype: "status", status: null, compact_result: "success", session_id: sid });
      out({ type: "system", subtype: "compact_boundary", session_id: sid, compact_metadata: { trigger: "manual", pre_tokens: 42000, post_tokens: 9000 } });
      out({ type: "user", message: { role: "user", content: "This session is being continued from a previous conversation." }, session_id: sid, isSynthetic: true });
      result();
    } else if (/^(work|tasks)(:|$)/.test(asks)) {
      const mine = { waiting: "work" as const };
      turn = mine;
      const [how, ...file] = asks.split(":");
      void work(mine, file.join(":") || "README.md", how === "tasks");
    } else if (isLong(asks)) {
      const mine = { waiting: "long" as const };
      turn = mine;
      void long(mine, asks);
    } else if (asks === "wait") {
      turn = { waiting: "steer" };
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "sleep" } }] }, session_id: sid });
    } else if (asks === "late") {
      turn = { waiting: "late" };
    } else if (asks === "huge") {
      turn = { waiting: null };
      process.stdout.write(HUGE_LINE);
    } else if (asks.startsWith("pick:")) {
      turn = { waiting: null };
      text(`Which one?\n\n[[choices: ${asks.slice("pick:".length)}]]`);
      result();
    } else if (asks.startsWith("bg:")) {
      const n = Number(asks.slice("bg:".length));
      const job = { task_id: "job-1", task_type: "local_bash", description: "sleep a while" };
      const notice = (body: string) => `<task-notification>\n<task-id>job-1</task-id>\n${body}\n</task-notification>`;
      const origin = { kind: "task-notification", producer: "session-task" };
      turn = { waiting: null };
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: "bg-tool", name: "Bash", input: { command: "sleep 9", run_in_background: true } }] }, session_id: sid });
      out({ type: "system", subtype: "background_tasks_changed", tasks: [job], session_id: sid });
      out({ type: "system", subtype: "task_started", ...job, tool_use_id: "bg-tool", is_backgrounded: true, session_id: sid });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bg-tool", content: "Command running in background with ID: job-1." }] }, session_id: sid });
      // A report that arrives while the turn runs is taken in mid-turn.
      out({ type: "user", message: { role: "user", content: notice('<summary>Monitor event: "sleep a while"</summary>\n<event>tick 0</event>') }, session_id: sid, isReplay: true, origin });
      text("started");
      result();
      void (async () => {
        await Bun.sleep(20);
        // Two reports arriving together: the CLI opens and closes a turn with nothing in it.
        out({ type: "system", subtype: "init", session_id: sid, model, permissionMode: mode });
        out({ type: "result", subtype: "success", is_error: false, num_turns: 0, result: "", session_id: sid, origin });
        for (let i = 1; i <= n; i++) {
          await Bun.sleep(20);
          out({ type: "system", subtype: "init", session_id: sid, model, permissionMode: mode });
          if (i === n) {
            out({ type: "system", subtype: "task_updated", task_id: "job-1", patch: { status: "completed", end_time: Date.now() }, session_id: sid });
            out({ type: "system", subtype: "task_notification", task_id: "job-1", tool_use_id: "bg-tool", status: "completed", summary: 'Background command "sleep a while" completed (exit code 0)', session_id: sid });
            out({ type: "system", subtype: "background_tasks_changed", tasks: [], session_id: sid });
          }
          text(`woke ${i}`);
          out({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: `woke ${i}`, session_id: sid, origin });
        }
      })();
    } else {
      turn = { waiting: null };
      text(`echo: ${said} [pid ${process.pid}] [model ${model}] [mode ${mode}] [effort ${effort}]`);
      result();
    }
  }
}

async function codex(args: string[]): Promise<void> {
  // Outside plan mode Codex offers its question tool only with this feature on.
  const canAsk = args.some((a, i) => a === "--enable" && args[i + 1] === "default_mode_request_user_input");
  let thread = "";
  let serial = 0;
  let turn: { id: string; waiting: "approval" | "steer" | "long" | null } | null = null;
  /** What was added to a `long` turn, read when its running call ends. */
  const added: { text?: string }[][] = [];
  const unique = process.env.FAKE_LIVE_SESSION === "unique";
  // FAKE_LIVE_RECORD: a rollout as Codex 0.167 writes one, so the agent's transcript route reads it back.
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  const rolloutOf = (id: string) => join(codexHome, "sessions", "2026", "12", "09", `rollout-2026-12-09T00-00-00-${id}.jsonl`);
  let rollout: string | null = null;
  const roll = (type: string, payload: Json) => {
    if (rollout) appendFileSync(rollout, `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`);
  };
  const openRollout = (id: string, copyOf?: string, through?: string) => {
    if (process.env.FAKE_LIVE_RECORD !== "1") return;
    rollout = rolloutOf(id);
    if (existsSync(rollout)) return;
    mkdirSync(dirname(rollout), { recursive: true });
    let lines: string[] = [];
    if (copyOf && existsSync(rolloutOf(copyOf))) {
      lines = readFileSync(rolloutOf(copyOf), "utf8").split("\n").filter(Boolean).slice(1);
      if (through) {
        const end = lines.findIndex((l) => { const e = JSON.parse(l) as Json; return e.type === "event_msg" && (e.payload as Json).type === "task_complete" && (e.payload as Json).turn_id === through; });
        if (end >= 0) lines = lines.slice(0, end + 1);
      }
    }
    writeFileSync(rollout, [JSON.stringify({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id, cwd: process.cwd(), cli_version: "0.167.0", source: "app-server" } }), ...lines].map((l) => `${l}\n`).join(""));
  };
  /** The fork's first turn says which turn it was copied through. */
  let threadConfig: unknown;
  let forkedThrough: string | null = null;
  // The thread's token totals, as Codex reports them after each request (`usage` turns only).
  let used = 0;
  const note = (method: string, params: Json) => out({ method, params: { threadId: thread, ...(turn ? { turnId: turn.id } : {}), ...params } });
  const say = (t: string) => {
    roll("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: t }] });
    note("item/completed", { item: { type: "agentMessage", id: `msg-${++serial}`, text: t } });
  };
  const complete = (status: string) => {
    roll("event_msg", { type: "task_complete", turn_id: turn!.id });
    note("turn/completed", { turn: { id: turn!.id, status, error: null } });
    turn = null;
  };
  const long = async (mine: NonNullable<typeof turn>, asks: string) => {
    const whole = await playLong(asks, {
      delta: (t) => note("item/agentMessage/delta", { itemId: `msg-${serial + 1}`, delta: t }),
      said: say,
      call: (id, command) => {
        roll("response_item", { type: "function_call", name: "Bash", arguments: JSON.stringify({ command }), call_id: id });
        note("item/started", { item: { type: "commandExecution", id, command, status: "inProgress" } });
      },
      result: (id, command, output) => {
        roll("response_item", { type: "function_call_output", call_id: id, output });
        note("item/completed", { item: { type: "commandExecution", id, command, status: "completed", exitCode: 0, aggregatedOutput: output } });
      },
      hear: () => {
        for (const input of added.splice(0)) {
          roll("response_item", { type: "message", role: "user", content: input.map((i) => ({ type: "input_text", text: i.text ?? "" })) });
          note("item/started", { item: { type: "userMessage", id: `u-${++serial}`, content: input } });
        }
      },
      going: () => turn === mine,
    });
    if (whole) complete("completed");
  };
  for await (const m of lines()) {
    const p = (m.params ?? {}) as Json;
    if (m.method === "initialize") out({ id: m.id, result: { userAgent: "fake" } });
    else if (m.method === "thread/start") {
      thread = unique ? crypto.randomUUID() : "thread-new";
      openRollout(thread);
      threadConfig = p.config;
      out({ id: m.id, result: { thread: { id: thread } } });
    } else if (m.method === "thread/resume") {
      thread = String(p.threadId);
      openRollout(thread);
      out({ id: m.id, result: { thread: { id: thread } } });
    } else if (m.method === "thread/fork") {
      if (p.ephemeral && !p.excludeTurns) {
        out({ id: m.id, error: { code: -32600, message: "ephemeral paginated thread/fork requires `excludeTurns: true`" } });
        continue;
      }
      thread = unique ? crypto.randomUUID() : `${String(p.threadId)}-fork`;
      forkedThrough = typeof p.lastTurnId === "string" ? p.lastTurnId : null;
      openRollout(thread, String(p.threadId), forkedThrough ?? undefined);
      out({ id: m.id, result: { thread: { id: thread } } });
    } else if (m.method === "thread/compact/start") {
      out({ id: m.id, result: {} });
      turn = { id: unique ? crypto.randomUUID() : `turn-${++serial}`, waiting: null };
      const item = { type: "contextCompaction", id: "compact-1" };
      note("turn/started", { turn: { id: turn.id, status: "inProgress" } });
      note("item/started", { item });
      if (process.env.FAKE_LIVE_COMPACT === "hold") continue;
      note("thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, last: { totalTokens: 300, inputTokens: 300, cachedInputTokens: 0, outputTokens: 0 }, modelContextWindow: 258000 } });
      note("item/completed", { item });
      roll("event_msg", { type: "item_completed", turn_id: turn.id, item: { type: "ContextCompaction", id: item.id } });
      complete("completed");
    } else if (m.method === "turn/start") {
      const input = p.input as { type: string; text?: string }[];
      const whole = input.map((i) => (i.type === "text" ? i.text : `[${i.type}]`)).join(" ");
      // As for Claude: what the message asks for is its last line.
      const said = whole.slice(whole.lastIndexOf("\n") + 1);
      turn = { id: unique ? crypto.randomUUID() : `turn-${++serial}`, waiting: null };
      out({ id: m.id, result: { turn: { id: turn.id, status: "inProgress" } } });
      roll("event_msg", { type: "task_started", turn_id: turn.id, model_context_window: 258000 });
      roll("turn_context", { turn_id: turn.id, cwd: process.cwd() });
      roll("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: whole }] });
      if (forkedThrough) {
        say(`[through ${forkedThrough}]`);
        forkedThrough = null;
      }
      note("item/started", { item: { type: "userMessage", id: `u-${serial}`, content: input } });
      if (said.startsWith("approve:")) {
        turn.waiting = "approval";
        const command = said.slice("approve:".length);
        note("item/started", { item: { type: "commandExecution", id: "cmd-1", command, status: "inProgress" } });
        out({ id: 100, method: "item/commandExecution/requestApproval", params: { threadId: thread, turnId: turn.id, itemId: "cmd-1", command, reason: "Run it" } });
      } else if (said.startsWith("file:")) {
        turn.waiting = "approval";
        note("item/started", { item: { type: "fileChange", id: "edit-1", changes: [{ path: "notes.txt", kind: { type: "add" }, diff: said.slice("file:".length).replaceAll("\\n", "\n") }], status: "inProgress" } });
        out({ id: 100, method: "item/fileChange/requestApproval", params: { threadId: thread, turnId: turn.id, itemId: "edit-1", reason: null } });
      } else if (said.startsWith("connector:") || said.startsWith("connector-form:")) {
        turn.waiting = "approval";
        const name = said.slice(said.indexOf(":") + 1);
        const own = said.startsWith("connector-form:");
        const _meta = own ? null : { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: name, tool_title: "Update page", tool_description: "Update a page", tool_params: { page: "Plan" }, tool_params_display: [{ name: "page", value: "Plan", display_name: "page" }] };
        out({ id: 102, method: "mcpServer/elicitation/request", params: { threadId: thread, turnId: own ? null : turn.id, serverName: "pages", environmentId: null, mode: "form", _meta, message: own ? name : `Allow the pages MCP server to run tool "${name}"?`, requestedSchema: { type: "object", properties: {} } } });
      } else if (said.startsWith("ask:") && canAsk) {
        turn.waiting = "approval";
        out({ id: 101, method: "item/tool/requestUserInput", params: { threadId: thread, turnId: turn.id, itemId: "ask-1", isBlocking: true, questions: [{ id: "pick", header: "Pick", question: said.slice("ask:".length), isOther: true, isSecret: false, options: [{ label: "A", description: "the first" }, { label: "B", description: "" }] }] } });
      } else if (isLong(said)) {
        turn.waiting = "long";
        void long(turn, said);
      } else if (said === "wait") {
        turn.waiting = "steer";
        note("item/started", { item: { type: "commandExecution", id: "cmd-1", command: "sleep", status: "inProgress" } });
      } else if (said === "retry" || said.startsWith("retry:")) {
        // As codex-cli 0.175 says it, seen against a service whose streams break off.
        const failed = (n: number, codexErrorInfo: unknown) => note("error", { error: { message: `Reconnecting... ${n}/2`, codexErrorInfo, additionalDetails: "stream disconnected before completion: stream closed before response.completed", misalignment: null }, willRetry: true });
        failed(1, "serverOverloaded");
        await Bun.sleep(Number(said.slice("retry:".length)) / 2);
        failed(2, { responseStreamDisconnected: { httpStatusCode: null } });
        await Bun.sleep(Number(said.slice("retry:".length)) / 2);
        note("item/started", { item: { type: "reasoning", id: "r-1", summary: [] } });
        say("answered");
        complete("completed");
      } else if (said === "huge") {
        process.stdout.write(HUGE_LINE);
      } else if (said === "config") {
        say(JSON.stringify(threadConfig ?? null));
        complete("completed");
      } else if (said === "usage") {
        // Each such turn spends 1000 input tokens (600 of them cached) and 50 output.
        used++;
        const last = { totalTokens: 1050, inputTokens: 1000, cachedInputTokens: 600, outputTokens: 50, reasoningOutputTokens: 0 };
        note("thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: 1050 * used, inputTokens: 1000 * used, cachedInputTokens: 600 * used, outputTokens: 50 * used, reasoningOutputTokens: 0 }, last, modelContextWindow: 258000 } });
        say("used");
        complete("completed");
      } else if (said === "requests") {
        // Three requests, each reported with the thread's grown total, the second report sent twice (as Codex does
        // now and then), then what two more spent, of which only the last one was reported.
        const sum = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
        const report = (input: number, cached: number, output: number, unseen = 0) => {
          const last = { totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: 0 };
          for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += last[k];
          sum.inputTokens += unseen;
          sum.totalTokens += unseen;
          const tokenUsage = { total: { ...sum }, last, modelContextWindow: 400000 };
          note("thread/tokenUsage/updated", { tokenUsage });
          return () => note("thread/tokenUsage/updated", { tokenUsage });
        };
        report(200_000, 150_000, 100);
        report(210_000, 200_000, 100)();
        report(300_000, 210_000, 100);
        report(1000, 0, 100, 5000);
        say("used");
        complete("completed");
      } else {
        say(`echo: ${whole} [pid ${process.pid}] [model ${p.model ?? "default"}] [approval ${p.approvalPolicy}] [sandbox ${(p.sandboxPolicy as Json | undefined)?.type}]`);
        complete("completed");
      }
    } else if (m.method === "turn/steer" && turn?.waiting === "long") {
      added.push(p.input as { text?: string }[]);
      out({ id: m.id, result: { turnId: turn.id } });
    } else if (m.method === "turn/steer") {
      if (!turn || turn.waiting !== "steer" || p.expectedTurnId !== turn.id) {
        out({ id: m.id, error: { code: -32600, message: "no active turn" } });
        continue;
      }
      // The answer and the turn's end in one write, so the host reads them in one chunk: the turn
      // ends before the host's steer call has returned, the hardest order for it.
      batch = [];
      out({ id: m.id, result: { turnId: turn.id } });
      const input = p.input as { text?: string }[];
      roll("response_item", { type: "message", role: "user", content: input.map((i) => ({ type: "input_text", text: i.text ?? "" })) });
      note("item/started", { item: { type: "userMessage", id: `u-${++serial}`, content: input } });
      note("item/completed", { item: { type: "commandExecution", id: "cmd-1", command: "sleep", status: "completed", exitCode: 0, aggregatedOutput: "" } });
      say(`heard: ${input.map((i) => i.text).join(" ")}`);
      complete("completed");
      process.stdout.write(batch.join(""));
      batch = null;
    } else if (m.method === "turn/interrupt") {
      out({ id: m.id, result: {} });
      if (turn) complete("interrupted");
    } else if (m.id === 101 && m.result) {
      if (!turn) continue;
      const answers = (m.result as { answers: Record<string, { answers: string[] }> }).answers;
      say(Object.keys(answers).length ? `answered ${JSON.stringify(answers)}` : "skipped");
      complete("completed");
    } else if (m.id === 102 && (m.result || m.error)) {
      if (!turn) continue;
      say(`connector ${JSON.stringify(m.result ?? m.error)}`);
      complete("completed");
    } else if (m.id === 100 && m.result) {
      const decision = (m.result as Json).decision;
      if (!turn) continue;
      note("serverRequest/resolved", { requestId: 100 });
      note("item/completed", { item: { type: "commandExecution", id: "cmd-1", command: "x", status: decision === "accept" ? "completed" : "declined", exitCode: decision === "accept" ? 0 : null, aggregatedOutput: decision === "accept" ? "ran" : null } });
      say(`done ${decision}`);
      complete("completed");
    } else if (m.id !== undefined && m.method) out({ id: m.id, error: { code: -32601, message: "unknown method" } });
  }
}

if (import.meta.main) {
  const [which, ...args] = process.argv.slice(2);
  // The health probe's questions (model/health.ts), answered as a signed-in CLI does.
  if (args[0] === "--version") console.log(`0.0.0-fake (${which} stand-in)`);
  else if (which === "claude" && args[0] === "auth" && args[1] === "status") console.log(JSON.stringify({ loggedIn: true, authMethod: "fake" }));
  else if (which === "codex" && args[0] === "login" && args[1] === "status") console.log("Logged in using a stand-in");
  else if (which === "claude") await claude(args);
  else await codex(args);
}
