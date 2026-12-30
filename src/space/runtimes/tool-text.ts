/**
 * How a tool call reads in a chat, shared by the live stream (src/space/agents/steps.ts) and restored
 * transcripts (transcripts.ts). Pure: the panel bundles it.
 */

/**
 * A rejected call's message without the CLI's wrapper and the guidance meant for the model: Claude
 * Code answers a deferred tool called before it was loaded (Monitor, often) with the parameter
 * error, a paragraph on loading the tool, and the tool's whole JSON schema.
 */
export function toolErrorText(text: string): string {
  const bare = text.replace(/^\s*<tool_use_error>/, "").replace(/<\/tool_use_error>\s*$/, "");
  const cut = bare.search(/\n*\s*(This tool's schema was not sent to the API|For reference, this tool's input schema is:)/);
  return (cut >= 0 ? bare.slice(0, cut) : bare).trim();
}

/**
 * Monitor (Claude Code's background watch) says what it watches in `description`: that line first,
 * then the command or socket that feeds it. Any other tool, or a Monitor call without a
 * description, is undefined and keeps the usual input.
 */
export function monitorInput(name: string, input: unknown): string | undefined {
  if (name.replace(/^mcp__.*__/, "").toLowerCase() !== "monitor" || typeof input !== "object" || input === null) return undefined;
  const i = input as { description?: unknown; command?: unknown; ws?: { url?: unknown } };
  if (typeof i.description !== "string" || !i.description.trim()) return undefined;
  const source = typeof i.command === "string" ? i.command : typeof i.ws?.url === "string" ? i.ws.url : "";
  return [i.description.trim(), source].filter(Boolean).join("\n");
}

/**
 * The blocks a runtime, or the program around it, writes into a user message for the model: what a
 * slash command or a `!` command was and printed, reminders, reports, what is open in an editor. By
 * name, because a message of the person's may begin with a tag as well (HTML or XML they ask about).
 */
const INJECTED = [
  // Claude Code, its desktop app and its IDE extensions
  "command-name", "command-message", "command-args", "local-command-caveat", "local-command-stdout", "local-command-stderr",
  "bash-input", "bash-stdout", "bash-stderr", "system-reminder", "user-prompt-submit-hook", "user-memory-input", "new-diagnostics",
  "task-notification", "scheduled-task", "teammate-message", "cross-session-message", "coordinator-task", "fork-boilerplate",
  "side-sessions-event", "ci-monitor-event", "artifact-view-context", "ide_opened_file", "ide_selection",
  // Codex
  "environment_context", "user_instructions", "turn_aborted", "subagent_notification", "user_shell_command",
  "send_user_message_question_reply", "guardian_context_omission", "guardian_tool_descriptions", "guardian_sync_review",
];
const INJECTED_RE = new RegExp(`^\\s*<(${INJECTED.join("|")})(?:\\s[^>]*)?>`);

/** What the person wrote of a user message: the injected blocks at its start left out, "" when there is nothing else in it. */
export function personWords(text: string): string {
  let rest = text;
  for (let open = INJECTED_RE.exec(rest); open; open = INJECTED_RE.exec(rest)) {
    const close = `</${open[1]}>`;
    const end = rest.indexOf(close, open[0].length);
    // Cut off before it closes: all of it is the block's.
    if (end < 0) return "";
    rest = rest.slice(end + close.length).trimStart();
  }
  return rest.trim() ? rest : "";
}

/**
 * Whether an assistant message is the line Claude Code writes itself, in no model's name, to close
 * a turn that asked for no answer. Its other lines of that kind carry API errors, which are shown.
 */
export function isNoReply(message: { model?: unknown; content?: unknown } | undefined): boolean {
  if (message?.model !== "<synthetic>" || !Array.isArray(message.content)) return false;
  const [only, ...more] = message.content as { type?: unknown; text?: unknown }[];
  return !more.length && only?.type === "text" && only.text === "No response requested.";
}

/** A message as it is sent: without white space around it, but where it has several lines the first keeps its indentation (pasted code). A command stays its first word. */
export function sentWords(text: string): string {
  const bare = text.trim();
  return !bare.includes("\n") || bare.startsWith("/") ? bare : text.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
}

/**
 * A background job's report as Claude Code hands it to the agent, a user message
 * `<task-notification><task-id>…</task-id><status>…</status><summary>…</summary><event>…</event></task-notification>`:
 * a Monitor event carries `<event>`, an ended job `<status>`. `line` is what the chat shows,
 * `detail` what opens under it; null for any other text.
 */
export type TaskNotice = { taskId: string; toolUseId?: string; status?: string; summary: string; event?: string; line: string; detail: string };

export function taskNotice(text: string): TaskNotice | null {
  const body = /^\s*<task-notification>([\s\S]*?)<\/task-notification>/.exec(text)?.[1];
  if (body === undefined) return null;
  const tag = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1]?.trim() || undefined;
  const taskId = tag("task-id") ?? "";
  const toolUseId = tag("tool-use-id");
  const status = tag("status");
  const summary = tag("summary") ?? "";
  const event = tag("event");
  const line = (event ? `${summary}: ${event.split("\n")[0]}` : summary) || taskId || "background job";
  const detail = [summary, event, status && `status: ${status}`].filter(Boolean).join("\n");
  return { taskId, ...(toolUseId ? { toolUseId } : {}), ...(status ? { status } : {}), summary, ...(event ? { event } : {}), line: line.slice(0, 300), detail: detail.slice(0, 12000) };
}

/**
 * A chat card line an app's CLI prints (docs/chat-cards.md): `::space-card {json}` on a line of its
 * own. Shared with the card extraction (agents/cards.ts) so a clipped tool output keeps it.
 */
export const CARD_LINE_PREFIX = "::space-card ";
/** The longest card line kept, and how many a reply may carry (docs/chat-cards.md). */
export const CARD_LINE_MAX = 16 * 1024;
export const CARDS_PER_REPLY = 4;

/** Terminal sequences: colours and cursor moves (CSI), titles and links (OSC), a character set, a single control. */
const SEQUENCES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z]|[=>78A-Z])/g;

/** An output as a terminal would leave it on the screen: no colour codes, and of a line drawn again and again (a progress bar) the last drawing. */
export function plainOutput(text: string): string {
  if (!/[\x1b\r]/.test(text)) return text;
  return text
    .replace(SEQUENCES, "")
    .split("\n")
    .map((line) => {
      const drawn = line.replace(/\r+$/, "");
      return drawn.slice(drawn.lastIndexOf("\r") + 1);
    })
    .join("\n");
}

/** The longest output a step keeps, live and restored. */
export const OUTPUT_MAX = 12_000;
/** The line that stands in an output for what was cut from its middle; a client may say it in its own language. */
export const LEFT_OUT = /^… (\d+) characters left out …$/m;

/** `text` without its middle, `max` characters with the line that says so: a command's outcome is at its end. Cut between lines where there are any near. */
function withoutMiddle(text: string, max: number): string {
  const room = max - 40;
  let head = Math.floor(room / 3);
  let tail = text.length - (room - head);
  const before = text.lastIndexOf("\n", head);
  if (before > head / 2) head = before;
  const after = text.indexOf("\n", tail);
  if (after >= 0 && after - tail < room / 3) tail = after + 1;
  // Never half of a character of two units.
  if (/[\ud800-\udbff]/.test(text[head - 1]!)) head--;
  if (/[\udc00-\udfff]/.test(text[tail]!)) tail++;
  return `${text.slice(0, head)}\n… ${tail - head} characters left out …\n${text.slice(tail)}`;
}

/**
 * A tool's output as plain text (`plainOutput`), cut to `max` characters: its beginning and its end kept, its card lines whole
 * after them: the cards of a long output (a batch add that printed a page first) still reach the
 * chat. What was cut once is not cut again.
 */
export function clipOutput(raw: string, max: number): string {
  const text = plainOutput(raw);
  if (text.length <= max) return text;
  if (!text.includes(CARD_LINE_PREFIX)) return withoutMiddle(text, max);
  const cards: string[] = [];
  const rest: string[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith(CARD_LINE_PREFIX) && line.length <= CARD_LINE_MAX && cards.length < CARDS_PER_REPLY) cards.push(line);
    else rest.push(line);
  }
  const words = rest.join("\n");
  return [words.length > max ? withoutMiddle(words, max) : words, ...cards].join("\n");
}
