import type { AgentView } from "../panel/view.ts";
import type { RuntimeRegistry } from "../runtimes/registry.ts";
import { SPACE_APP } from "../space-app.ts";

/**
 * The built-in agents of every Space, the one place they are defined: each one's name within the
 * app `space` (`*_NAME`, what a route's `:agent` and the manifest-style `{ app, agent }` take) and its
 * full id `space/<name>` (`*_AGENT`, what runs, sessions, team rows, topics and delegations store and
 * the API answers). The ids are stored in space.db on every Space and named by clients, so their
 * values never change (builtin.test.ts pins them). Also here: the views `/api/agents` lists them by,
 * the tools some run without an approval, and which of them keep the workspace memory. Their prompts
 * are their services' (orders/prompt.ts, feedback/prompt.ts, pages/prompt.ts, develop/prompt.ts), and
 * a turn is resolved in agents/api.ts.
 */

/** Space Assistant, the default chat identity. */
export const ASSISTANT_NAME = "assistant";
export const ASSISTANT_AGENT = `${SPACE_APP}/${ASSISTANT_NAME}` as const;

/** The Director (docs/orders.md#the-built-in-director): takes every order and delegates. */
export const DIRECTOR_NAME = "director";
export const DIRECTOR_AGENT = `${SPACE_APP}/${DIRECTOR_NAME}` as const;

/** The Engineer (docs/orders.md#built-in-members): changes an app's source, briefed by the Director. */
export const ENGINEER_NAME = "engineer";
export const ENGINEER_AGENT = `${SPACE_APP}/${ENGINEER_NAME}` as const;

/** The Fix Engineer (docs/feedback.md): the agent behind Fix this on an app's page. */
export const FIXER_NAME = "ui-fixer";
export const FIXER_AGENT = `${SPACE_APP}/${FIXER_NAME}` as const;

/** The page editor (docs/pages.md#the-conversation): changes a page published in W-Pages. */
export const PAGE_EDITOR_NAME = "page-editor";
export const PAGE_EDITOR_AGENT = `${SPACE_APP}/${PAGE_EDITOR_NAME}` as const;

/** The Developer (docs/develop.md#the-agent): the Develop page's coding agent, whose turns need a Develop session. */
export const DEVELOPER_NAME = "developer";
export const DEVELOPER_AGENT = `${SPACE_APP}/${DEVELOPER_NAME}` as const;

/** The Operator (docs/ops.md#the-agents): finds out how the Space is doing and why something fails. */
export const OPERATOR_NAME = "operator";
export const OPERATOR_AGENT = `${SPACE_APP}/${OPERATOR_NAME}` as const;

/** The Platform Engineer (docs/ops.md#the-agents): maintains ai-space itself. */
export const PLATFORM_ENGINEER_NAME = "platform-engineer";
export const PLATFORM_ENGINEER_AGENT = `${SPACE_APP}/${PLATFORM_ENGINEER_NAME}` as const;

/**
 * What the Director, and any other agent that may start conversations of its own (`mayDelegate`,
 * api.ts), may run without an approval besides reading (Claude Code's allowed-tools syntax): the
 * delegation commands. What a delegate may do is the delegate's own permission.
 */
export const DELEGATE_COMMAND = "space delegate";
export const DELEGATE_TOOLS = [`Bash(${DELEGATE_COMMAND}:*)`] as const;

/** When to hand work to a conversation of its own, and how (docs/orders.md#what-the-agents-are-told): added to the prompt of an agent that may. */
export const childrenPrompt = (agent: string): string => [
  "You can hand work to another agent in a conversation of its own: `space delegate`. Do it yourself when it is short and belongs here. Hand it over when:",
  // Those two write the code themselves.
  ...(agent === ENGINEER_AGENT || agent === DEVELOPER_AGENT ? [] : ["- the code of an app that is not yours changes: to that app's assistant (<app>/assistant) when it has one, else to `engineer`;"]),
  "- the work is long and stands on its own, so this conversation stays free;",
  "- it must happen on another machine: <machine>/<app>/<agent>.",
  "",
  "  space delegate start <role or agent> --brief-file - <<'BRIEF'",
  "  Goal, Where, Done when, Do not touch: the other agent sees nothing else.",
  "  BRIEF",
  "",
  "`space delegate help` lists the rest (say, stop, show, ls). The person may be asked before it starts, so give that command a timeout of ten minutes. Once it has started, tell the person in one line who has it and end your turn: the result comes back to this conversation by itself. The other agent never has more permission than you; do not hand work over to get around a refusal.",
].join("\n");

/**
 * What the Engineer may run without an approval besides reading: making, listing and reading its
 * worktrees (docs/worktrees.md). Removing one stays under its permission setting.
 */
export const ENGINEER_TOOLS = ["Bash(space worktree add:*)", "Bash(space worktree ls:*)", "Bash(space worktree show:*)", "Bash(space worktree pr:*)"] as const;

/** Where a built-in agent's picture is served (builtin-avatars.ts). */
const avatarOf = (name: string) => `/api/agents/${SPACE_APP}/${name}/avatar`;

/** Space Assistant: the default chat identity, working in the workspace root. */
export function spaceAgentView(runtimes?: RuntimeRegistry, defaultModel?: string): AgentView {
  return {
    id: ASSISTANT_AGENT,
    app: SPACE_APP,
    name: ASSISTANT_NAME,
    title: "Space Assistant",
    description: "The workspace assistant: knows the apps, reads their manifests and files, helps operate the space.",
    i18n: { zh: { title: "空间助手", description: "工作区助手：了解各个应用，读取它们的清单和文件，协助运维这个空间。" } },
    avatar: avatarOf(ASSISTANT_NAME),
    appIcon: "✨",
    runtime: runtimes ? baseRuntime(runtimes, defaultModel) : "claude",
    ...(runtimes ? chatChoices(runtimes) : {}),
  };
}

/**
 * The space's Fix Engineer (docs/feedback.md): fixes an app from feedback sent with the button on its
 * page. It works in the workspace root and changes one app's source checkout per run; the feedback
 * service starts it, and the person can chat with it like any agent.
 */
export function fixerAgentView(runtimes?: RuntimeRegistry, defaultModel?: string): AgentView {
  return {
    id: FIXER_AGENT,
    app: SPACE_APP,
    name: FIXER_NAME,
    title: "Fix Engineer",
    description: "Fixes apps from what people send with the Fix this button on their pages: changes only that app's source, runs its checks, deploys, and hands the result back for review.",
    i18n: { zh: { title: "修复工程师", description: "处理 app 页面上「随手改」按钮发来的问题：只改这个 app 的源码，跑检查、部署，再交回给你验收。" } },
    avatar: avatarOf(FIXER_NAME),
    appIcon: "🛠",
    runtime: runtimes ? baseRuntime(runtimes, defaultModel) : "claude",
    ...(runtimes ? chatChoices(runtimes) : {}),
  };
}

/**
 * The space's Director (docs/orders.md#the-built-in-director): takes every order, spoken or typed,
 * one conversation per topic. The orders service starts its turns; the person can chat with it too.
 */
export function directorAgentView(runtimes?: RuntimeRegistry, defaultModel?: string): AgentView {
  return {
    id: DIRECTOR_AGENT,
    app: SPACE_APP,
    name: DIRECTOR_NAME,
    title: "Director",
    description: "Takes your orders, spoken or typed, one conversation per topic: answers, looks things up, records to-dos, and asks you when an order needs more.",
    i18n: { zh: { title: "总管", description: "接你的口谕（说的或打的），一个话题一个对话：回答、查资料、记待办，需要你拿主意时会问你。" } },
    avatar: avatarOf(DIRECTOR_NAME),
    appIcon: "📜",
    runtime: runtimes ? baseRuntime(runtimes, defaultModel) : "claude",
    ...(runtimes ? chatChoices(runtimes) : {}),
  };
}

/**
 * The space's Engineer (docs/orders.md#built-in-members): changes an app's source as the Director
 * briefs it, up to a pull request; it deploys only when the brief says so.
 */
export function engineerAgentView(runtimes?: RuntimeRegistry, defaultModel?: string): AgentView {
  return {
    id: ENGINEER_AGENT,
    app: SPACE_APP,
    name: ENGINEER_NAME,
    title: "Engineer",
    description: "Changes an app's source in app-src/<app>/ as the Director briefs it: in a worktree, checked, up to a pull request; it deploys only when the brief says so.",
    i18n: { zh: { title: "工程师", description: "按总管的交代改一个 app 的源码（app-src/<app>/）：在工作树里改、跑检查、开 PR；交代里说了部署才部署。" } },
    avatar: avatarOf(ENGINEER_NAME),
    appIcon: "🧰",
    runtime: runtimes ? baseRuntime(runtimes, defaultModel) : "claude",
    ...(runtimes ? chatChoices(runtimes) : {}),
  };
}

/**
 * The space's page editor (docs/pages.md#the-conversation): changes a page published in W-Pages when the
 * conversation that published it cannot be continued, on the page's files exported under
 * `data/pages/work/<name>/`. The pages service starts its turns; the person can chat with it too.
 */
export function pageEditorAgentView(runtimes?: RuntimeRegistry, defaultModel?: string): AgentView {
  return {
    id: PAGE_EDITOR_AGENT,
    app: SPACE_APP,
    name: PAGE_EDITOR_NAME,
    title: "Page Editor",
    description: "Changes one page in W-Pages: edits its exported files, publishes them again under the same name and says what changed.",
    i18n: { zh: { title: "网页编辑", description: "改 W-Pages 里的一个网页：编辑导出的文件，按原名重新发布，并说明改了什么。" } },
    avatar: avatarOf(PAGE_EDITOR_NAME),
    appIcon: "🌐",
    runtime: runtimes ? baseRuntime(runtimes, defaultModel) : "claude",
    ...(runtimes ? chatChoices(runtimes) : {}),
  };
}

/**
 * The space's Developer (docs/develop.md#the-agent): the coding agent of the Develop page. Each of its
 * conversations is a Develop session and runs in that session's directory, which the chat route takes
 * from the session row; a turn without a session is refused.
 */
export function developerAgentView(runtimes?: RuntimeRegistry, defaultModel?: string): AgentView {
  return {
    id: DEVELOPER_AGENT,
    app: SPACE_APP,
    name: DEVELOPER_NAME,
    title: "Developer",
    description: "Works with you in a directory of this machine on the Develop page: reads, changes and runs the code there, following the repository's own instructions.",
    i18n: { zh: { title: "开发助手", description: "在「开发」页面里和你一起在这台机器的某个目录中工作：读、改、运行那里的代码，遵循仓库自己的约定。" } },
    avatar: avatarOf(DEVELOPER_NAME),
    appIcon: "💻",
    runtime: runtimes ? baseRuntime(runtimes, defaultModel) : "claude",
    ...(runtimes ? chatChoices(runtimes) : {}),
  };
}

/** The space's Operator (docs/ops.md#the-agents): reads what the watch found and looks into it. */
export function operatorAgentView(runtimes?: RuntimeRegistry, defaultModel?: string): AgentView {
  return {
    id: OPERATOR_AGENT,
    app: SPACE_APP,
    name: OPERATOR_NAME,
    title: "Operator",
    description: "Finds out how the Space is doing: problems, services, tasks, backups and the other machines, and why something fails. Looks only, and repairs when you ask.",
    i18n: { zh: { title: "运维助手", description: "查看空间的运行情况：故障、服务、任务、备份和其他机器，并查明为什么出错。平时只看，你让它修它才动手。" } },
    avatar: avatarOf(OPERATOR_NAME),
    appIcon: "🩺",
    runtime: runtimes ? baseRuntime(runtimes, defaultModel) : "claude",
    ...(runtimes ? chatChoices(runtimes) : {}),
  };
}

/** The space's Platform Engineer (docs/ops.md#the-agents): upgrades, backups, routing, connections. */
export function platformEngineerAgentView(runtimes?: RuntimeRegistry, defaultModel?: string): AgentView {
  return {
    id: PLATFORM_ENGINEER_AGENT,
    app: SPACE_APP,
    name: PLATFORM_ENGINEER_NAME,
    title: "Platform Engineer",
    description: "Maintains ai-space itself: upgrades, backups and restores, the router and the connections between machines, and reviews platform changes.",
    i18n: { zh: { title: "平台工程师", description: "维护 ai-space 本身：升级、备份与恢复、路由和机器之间的连接，并评审平台变更。" } },
    avatar: avatarOf(PLATFORM_ENGINEER_NAME),
    appIcon: "🏗",
    runtime: runtimes ? baseRuntime(runtimes, defaultModel) : "claude",
    ...(runtimes ? chatChoices(runtimes) : {}),
  };
}

/** The space's own agents, in the order the agent list shows them. */
export function builtinAgentViews(runtimes?: RuntimeRegistry, defaultModel?: string): AgentView[] {
  return [spaceAgentView(runtimes, defaultModel), directorAgentView(runtimes, defaultModel), engineerAgentView(runtimes, defaultModel), fixerAgentView(runtimes, defaultModel), pageEditorAgentView(runtimes, defaultModel), developerAgentView(runtimes, defaultModel), operatorAgentView(runtimes, defaultModel), platformEngineerAgentView(runtimes, defaultModel)];
}

/** The runtime/tier values any agent's chat may pick. */
export function chatOptions(runtimes: RuntimeRegistry): NonNullable<AgentView["modelOptions"]> {
  return runtimes.tierOptions().filter((o) => o.capabilities.chat).map(({ value, runtime, tier, model, unavailable }) => ({ value, runtime, tier, model, ...(unavailable ? { unavailable } : {}) }));
}

/** All an agent's chat may pick, as its view carries it: the runtimes' tiers, and the model gateway's own models. */
export function chatChoices(runtimes: RuntimeRegistry): Pick<AgentView, "modelOptions" | "gateway"> {
  const gateway = runtimes.gatewayChoices();
  return { modelOptions: chatOptions(runtimes), ...(gateway ? { gateway } : {}) };
}

/** The runtime a built-in agent chats on when nothing names one: the default model's, else Claude Code, else the first that chats. */
export function baseRuntime(runtimes: RuntimeRegistry, defaultModel?: string): string {
  if (defaultModel?.includes("/")) return defaultModel.split("/")[0]!;
  return runtimes.get("claude")?.capabilities.chat ? "claude" : runtimes.list().find((r) => r.capabilities.chat)?.name ?? runtimes.default?.name ?? runtimes.list()[0]!.name;
}

/**
 * What the built-in agents remember (docs/app-spec.md#memory): Space Assistant and the Director talk
 * with the person and keep the workspace memory; the engineers and the page editor work from a brief,
 * and what they learn about an app belongs in its AGENTS.md, where it travels with the source.
 */
export const BUILTIN_MEMORY: Record<string, "shared" | "none"> = { [ASSISTANT_NAME]: "shared", [DIRECTOR_NAME]: "shared", [ENGINEER_NAME]: "none", [FIXER_NAME]: "none", [PAGE_EDITOR_NAME]: "none", [DEVELOPER_NAME]: "none", [OPERATOR_NAME]: "none", [PLATFORM_ENGINEER_NAME]: "none" };
