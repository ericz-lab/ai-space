import type { ConversationState } from "../../../space/conversations/types.ts";
import type { DelegationState } from "../../../space/agents/delegation-view.ts";
import type { ToolVariant } from "../../../space/agents/steps.ts";
import type { Level } from "../../../space/permissions/types.ts";
import type { ChatEffort } from "../../../space/runtimes/types.ts";

/**
 * What the terminal chat says, in English and Chinese. A thing the panel shows too is called what the
 * panel calls it (src/web/messages.ts, src/web/shell/strings/perms.ts): permission levels, effort,
 * answers to an approval, a step's state.
 */

const n = (count: number, one: string, many: string) => (count === 1 ? one : many.replace("{n}", String(count)));

const en = {
  /** A label and what it is about. */
  pair: (label: string, text: string) => `${label}: ${text}`,
  hints: (windows: boolean) => `/help for commands · @ for files · ${windows ? "/permission" : "Shift+Tab"} for permission`,
  on: (machine: string) => `on ${machine}`,
  defaultModel: "default model",
  perm: { plan: "Plan", ask: "Ask", edit: "Edit", full: "Full" } satisfies Record<Level, string> as Record<Level, string>,
  permHint: {
    plan: "Reads and plans; changes nothing",
    ask: "Asks before an edit or a command",
    edit: "Edits files without asking; asks before commands",
    full: "Edits and runs commands without asking",
  } as Record<Level, string>,
  effort: { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" } as Record<ChatEffort, string>,
  effortDefault: "Default",
  effortDefaultHint: "the runtime's own",

  // The status line and the footer.
  thinking: "Thinking…",
  working: "Working…",
  running: (name: string) => `Running ${name}…`,
  stopping: "Stopping…",
  escStops: "Esc to stop",
  seconds: (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`),
  context: (pct: number) => `context ${pct}% full`,
  effortOf: (effort: string) => `effort ${effort.toLowerCase()}`,
  reconnecting: "Reconnecting…",
  queued: "Queued",
  unread: "Sent, not read yet",
  endedUnread: "The turn ended before the agent read this. It is back in the editor, not sent.",
  sending: "Sending…",
  againToLeave: "Press Ctrl+C again to leave",
  choicesHint: "Tab picks an answer, Enter sends it",

  // The transcript.
  tool: { bash: "Bash", read: "Read", write: "Write", edit: "Edit", search: "Search", web: "Web", code: "Code", task: "Agent", plan: "Plan", monitor: "Monitor" } as Partial<Record<ToolVariant, string>>,
  state: { running: "Running", background: "Running in background", failed: "Failed", incomplete: "No result received", stopped: "Stopped", waiting: "Waiting for you", allowed: "Allowed", denied: "Denied", cancelled: "Not answered" } as Record<string, string>,
  todoOf: (done: number, total: number) => `${done} of ${total}`,
  todoDone: "All done",
  todoMore: (count: number) => `+${count} more`,
  reads: (count: number) => n(count, "read 1 file", "read {n} files"),
  searches: (count: number) => n(count, "searched once", "searched {n} times"),
  moreLines: (count: number) => `${n(count, "1 more line", "{n} more lines")} · Ctrl+O`,
  earlierLines: (count: number) => `${n(count, "1 earlier line", "{n} earlier lines")} · Ctrl+O`,
  added: "added to the reply",
  notice: "Background event",
  backgroundTurn: "Started by a background event",
  delegation: (id: number) => `Delegation #${id}`,
  delegationState: { running: "Working", waiting: "Waiting for you", done: "Done", error: "Failed", stopped: "Stopped", timeout: "Timed out", interrupted: "Interrupted" } as Record<DelegationState, string>,
  answered: "Answered",
  skipped: "Skipped",
  endStopped: "Stopped",
  endFailed: "Failed",
  endLost: "Lost the connection to this turn",

  // Approvals and questions.
  approve: (tool: string) => `Allow ${tool}?`,
  waitingMore: (count: number) => `+${count} more waiting`,
  why: "Why",
  allowOnce: "Allow once",
  allowSession: "Allow for this session",
  allowAlways: "Always allow",
  deny: "Deny",
  approvalKeys: "↑↓ and Enter, or a number on its own · Esc denies",
  /** While what is typed goes to the draft under the prompt. */
  writingKeys: "You are writing below · ↑↓ goes back to the answers",
  answerFailed: (error: string) => `The answer did not reach the agent: ${error}`,
  question: (at: number, of: number) => (of > 1 ? `Question ${at} of ${of}` : "Question"),
  ownAnswer: "Type your own answer",
  oneKeys: "↑↓ and Enter, or a number on its own · Esc skips",
  manyKeys: "Space marks, Enter sends · Esc skips",
  typeKeys: "Enter sends · Esc goes back",
  typeOnlyKeys: "Enter sends · Esc skips",

  // Lists.
  listKeys: "↑↓ and Enter · type to filter · Esc closes",
  shortListKeys: "↑↓ and Enter · Esc closes",
  nothingFits: "Nothing matches",
  filter: "Filter",

  // Commands.
  cmd: {
    help: "Show the commands and keys",
    model: "Choose the model",
    permission: "Choose the permission",
    effort: "Choose the effort",
    compact: "Compact the conversation; say after it what to keep",
    new: "Start a new conversation here",
    resume: "Go on with an earlier conversation",
    stop: "Stop the running turn",
    exit: "Leave; a running turn goes on in the Space",
  },
  keep: "[what to keep]",
  keys: (windows: boolean): [string, string][] => [
    ["Enter", "send; while a turn runs, add to it"],
    [windows ? "Ctrl+J, Alt+Enter" : "Shift+Enter, Alt+Enter, Ctrl+J", "a new line"],
    ["Esc", "stop the running turn"],
    ...(windows ? [] : [["Shift+Tab", "next permission: Ask, Edit, Plan"] satisfies [string, string]]),
    ["Ctrl+O", "a tool's full output"],
    ["↑ ↓", "earlier messages"],
    ["Ctrl+C", "clear the draft; twice to leave"],
  ],
  modelTitle: "Model",
  unavailable: { "signed-out": "not signed in", offline: "offline" },
  current: "in use",
  modelUnavailable: (model: string, why: string) => `${model} cannot be used now: ${why}.`,
  noModel: (name: string) => `There is no model called ${name}.`,
  noSuch: (name: string, all: string) => `${name} is not one of: ${all}.`,
  permissionTitle: "Permission",
  effortTitle: "Effort",
  resumeTitle: "Go on with a conversation",
  noResumable: "There is no earlier conversation.",
  untitled: "(untitled)",
  thisMachine: "this machine",
  conversation: { working: "working", "needs-you": "waiting for you", failed: "failed", done: "done", idle: "" } as Record<ConversationState, string>,
  ago: (ms: number) => {
    const min = Math.floor(ms / 60_000);
    return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 1440 ? `${Math.floor(min / 60)} h ago` : `${Math.floor(min / 1440)} d ago`;
  },
  fullTitle: "Set the permission to Full? The agent then changes files and runs any command without asking you.",
  fullNo: "No, leave it as it is",
  fullYes: "Yes, set it to Full",
  fromNext: "This holds from the next turn on.",
  compacting: "Compacting the context…",
  compacted: "Context compacted",
  notSent: (error: string) => `Not sent: ${error}`,
  notStopped: (error: string) => `The stop did not reach the Space: ${error}`,
  notRunning: "No turn is running.",
  noOutput: "No tool has any output yet.",
  outputKeys: "↑↓ scroll · ←→ other tools · Esc closes",
  lines: (from: number, to: number, of: number) => `lines ${from}-${to} of ${of}`,
  goesOn: (command: string) => `The turn goes on in the Space. Come back to it with: ${command}`,
  comeBack: (command: string) => `Go on with this conversation: ${command}`,
  unsent: "These words may not have been sent:",
};

export type Strings = typeof en;

const zh: Strings = {
  pair: (label, text) => `${label}：${text}`,
  hints: (windows) => `/help 看命令 · @ 选文件 · ${windows ? "/permission" : "Shift+Tab"} 换权限`,
  on: (machine) => `在 ${machine} 上`,
  defaultModel: "默认模型",
  perm: { plan: "只规划", ask: "先问", edit: "可改文件", full: "完全" },
  permHint: {
    plan: "只读和规划，不做改动",
    ask: "改文件或运行命令前先问",
    edit: "直接改文件；运行命令前先问",
    full: "改文件和运行命令都不问",
  },
  effort: { low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高" },
  effortDefault: "默认",
  effortDefaultHint: "运行时自己的设置",

  thinking: "思考中…",
  working: "工作中…",
  running: (name) => `正在运行 ${name}…`,
  stopping: "正在停止…",
  escStops: "按 Esc 停止",
  seconds: (s) => (s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`),
  context: (pct) => `上下文已用 ${pct}%`,
  effortOf: (effort) => `强度：${effort}`,
  reconnecting: "重新连接中…",
  queued: "排队中",
  unread: "已送达，尚未读到",
  endedUnread: "代理还没读到这些话，本轮就结束了。已放回输入框，没有再发送。",
  sending: "发送中…",
  againToLeave: "再按一次 Ctrl+C 离开",
  choicesHint: "按 Tab 选一个回答，回车发送",

  tool: { bash: "运行命令", read: "读取", write: "写入", edit: "编辑", search: "搜索", web: "网页", code: "代码", task: "子代理", plan: "计划", monitor: "监控" },
  state: { running: "运行中", background: "后台运行中", failed: "失败", incomplete: "未收到结果", stopped: "已停止", waiting: "等你确认", allowed: "已允许", denied: "已拒绝", cancelled: "未作答" },
  todoOf: (done, total) => `${done}/${total}`,
  todoDone: "全部完成",
  todoMore: (count) => `还有 ${count} 项`,
  reads: (count) => `读了 ${count} 个文件`,
  searches: (count) => `搜索了 ${count} 次`,
  moreLines: (count) => `后面还有 ${count} 行 · Ctrl+O`,
  earlierLines: (count) => `前面 ${count} 行 · Ctrl+O`,
  added: "已加入正在进行的回复",
  notice: "后台事件",
  backgroundTurn: "由后台事件触发",
  delegation: (id) => `委派 #${id}`,
  delegationState: { running: "进行中", waiting: "等你确认", done: "已完成", error: "失败", stopped: "已停止", timeout: "超时", interrupted: "被中断" },
  answered: "已回答",
  skipped: "已跳过",
  endStopped: "已停止",
  endFailed: "失败",
  endLost: "与本轮的连接已断开",

  approve: (tool) => `允许 ${tool} 吗？`,
  waitingMore: (count) => `还有 ${count} 项等你确认`,
  why: "原因",
  allowOnce: "允许这一次",
  allowSession: "本会话内都允许",
  allowAlways: "总是允许",
  deny: "拒绝",
  approvalKeys: "↑↓ 加回车，或单按一个数字 · Esc 拒绝",
  writingKeys: "正在下面写草稿 · 按 ↑↓ 回到选项",
  answerFailed: (error) => `答复没有送到 agent：${error}`,
  question: (at, of) => (of > 1 ? `问题 ${at}/${of}` : "问题"),
  ownAnswer: "自己输入答案",
  oneKeys: "↑↓ 加回车，或单按一个数字 · Esc 跳过",
  manyKeys: "空格勾选，回车发送 · Esc 跳过",
  typeKeys: "回车发送 · Esc 返回",
  typeOnlyKeys: "回车发送 · Esc 跳过",

  listKeys: "↑↓ 加回车 · 输入可筛选 · Esc 关闭",
  shortListKeys: "↑↓ 加回车 · Esc 关闭",
  nothingFits: "没有匹配的",
  filter: "筛选",

  cmd: {
    help: "查看命令和按键",
    model: "选择模型",
    permission: "选择权限",
    effort: "选择思考强度",
    compact: "压缩对话，后面可以写要保留什么",
    new: "在这里新开一个对话",
    resume: "接着做以前的对话",
    stop: "停止正在进行的这轮",
    exit: "离开；进行中的这轮会在 Space 里继续",
  },
  keep: "[要保留什么]",
  keys: (windows) => [
    ["回车", "发送；进行中则加入这轮"],
    [windows ? "Ctrl+J、Alt+回车" : "Shift+回车、Alt+回车、Ctrl+J", "换行"],
    ["Esc", "停止正在进行的这轮"],
    ...(windows ? [] : [["Shift+Tab", "切换权限：先问、可改文件、只规划"] satisfies [string, string]]),
    ["Ctrl+O", "查看工具的完整输出"],
    ["↑ ↓", "以前发过的消息"],
    ["Ctrl+C", "清空草稿；连按两次离开"],
  ],
  modelTitle: "模型",
  unavailable: { "signed-out": "未登录", offline: "离线" },
  current: "使用中",
  modelUnavailable: (model, why) => `${model} 现在不能用：${why}。`,
  noModel: (name) => `没有叫 ${name} 的模型。`,
  noSuch: (name, all) => `没有 ${name}，可选的有：${all}。`,
  permissionTitle: "权限",
  effortTitle: "思考强度",
  resumeTitle: "接着做哪个对话",
  noResumable: "还没有以前的对话。",
  untitled: "（无标题）",
  thisMachine: "本机",
  conversation: { working: "进行中", "needs-you": "等你处理", failed: "失败", done: "已完成", idle: "" },
  ago: (ms) => {
    const min = Math.floor(ms / 60_000);
    return min < 1 ? "刚刚" : min < 60 ? `${min} 分钟前` : min < 1440 ? `${Math.floor(min / 60)} 小时前` : `${Math.floor(min / 1440)} 天前`;
  },
  fullTitle: "把权限设为「完全」吗？之后 agent 改文件、运行任何命令都不再问你。",
  fullNo: "不，保持原样",
  fullYes: "是，设为完全",
  fromNext: "从下一轮开始生效。",
  compacting: "正在压缩上下文…",
  compacted: "上下文已压缩",
  notSent: (error) => `没有发出：${error}`,
  notStopped: (error) => `停止指令没有送达：${error}`,
  notRunning: "现在没有进行中的回合。",
  noOutput: "还没有工具输出。",
  outputKeys: "↑↓ 滚动 · ←→ 换一个工具 · Esc 关闭",
  lines: (from, to, of) => `第 ${from}-${to} 行，共 ${of} 行`,
  goesOn: (command) => `这轮会在 Space 里继续。回来接着看：${command}`,
  comeBack: (command) => `接着这个对话：${command}`,
  unsent: "下面这些话可能没有发出：",
};

/**
 * Whether the screen names the keys of Windows: a release there comes without the library's native files, and
 * without them Shift+Tab arrives as Tab and Shift+Enter as Enter.
 */
export const onWindows = (): boolean => process.platform === "win32";

export const stringsOf = (lang: "en" | "zh"): Strings => (lang === "zh" ? zh : en);
