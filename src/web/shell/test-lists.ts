/** Small lists for the shell's tests: only what a test names, the rest plain. */
import type { ConversationView } from "../../space/conversations/types.ts";
import type { AgentInfo, AppInfo } from "../api.ts";
import type { ShellApi } from "./context.ts";

export const talk = (id: string, over: Partial<ConversationView> = {}): ConversationView => ({
  id, machine: null, source: "chat", agent: "space/assistant", sid: null, ref: null, app: null, title: id, state: "idle", runId: null,
  unread: false, pinned: false, archived: false, parentId: null, createdAt: 0, lastActiveAt: 0, ...over,
});

export const agent = (id: string, over: Partial<AgentInfo> = {}): AgentInfo => {
  const [app = "", name = ""] = id.split("/").slice(-2);
  return { id, app, name, title: name, avatar: "/a.svg", appIcon: "/i.svg", runtime: "codex", ...over };
};

export const app = (id: string, over: Partial<AppInfo> = {}): AppInfo => ({
  id, name: id.split("/").at(-1) ?? id, title: id, icon: "/i.svg", url: `https://${id.replace("/", "-")}.example.com/`, status: "active", manifestOnly: false, hidden: false, agents: [], widgets: [], ...over,
});

export const shell = (over: Partial<ShellApi> = {}): ShellApi => ({
  route: { at: "start" }, go: () => {}, apps: [], agents: [], conversations: [], machines: [], dashboards: [], rail: [], setRail: async () => {}, reload: () => {}, openTab: () => {}, loaded: true, appUrl: () => undefined, ...over,
});
