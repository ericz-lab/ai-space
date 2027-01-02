/** What the shell's regions share: its lists, where it is, and how to go elsewhere. Given by Shell.tsx. */
import { createContext, useContext } from "react";
import type { ConversationMachine, ConversationView } from "../../space/conversations/types.ts";
import type { DashboardView } from "../../space/dashboards/types.ts";
import type { ShellKey } from "../../space/shell-keys.ts";
import type { AgentInfo, AppInfo } from "../api.ts";
import type { PaneTab, Route } from "./route.ts";

export type ShellApi = {
  route: Route;
  go: (r: Route) => void;
  apps: AppInfo[];
  /** Every agent, the apps' own assistants included and those run here for an app elsewhere (`/api/agents?implicit=1&away=1`). */
  agents: AgentInfo[];
  conversations: ConversationView[];
  machines: ConversationMachine[];
  /** Sessions started outside ai-space, which only Progress shows (docs/work.md). */
  outside?: ConversationView[];
  dashboards: DashboardView[];
  /** The rail's pinned refs, in order. */
  rail: string[];
  setRail: (refs: string[]) => Promise<void>;
  /** Read the lists again after a change made here. */
  reload: () => void;
  /** The page saw a turn of this conversation end: it is read, and the lists are asked for once. */
  turnEnded?: (id: string) => void;
  /** Show a tab in the right pane beside the conversation; a phone shows it over the page. */
  openTab: (t: PaneTab) => void;
  /** Put tabs beside this conversation, the last in front, wherever the person is by now; a phone keeps its page. */
  putBeside?: (conversation: string, tabs: PaneTab[]) => void;
  /** Show this conversation as the page itself, without its app beside it. */
  showAlone?: (conversation: string) => void;
  /** The lists have been read once: an app that is not among them is gone, not still coming. */
  loaded?: boolean;
  /** The conversations have been read once: an empty list means there is none. */
  listed?: boolean;
  /** How often this page met the Server again after a gap (it restarted, the page was hidden): sessions made before may be gone. */
  returns?: number;
  /** The address to open an app at (theme, language, the near origin). */
  appUrl: (id: string) => string | undefined;
  /**
   * Put text into a conversation's message box as the person's draft; it is never sent by itself. `conversation`
   * null: the one that is open, else a new one. Absent: a component's `space.send` does nothing.
   */
  putDraft?: (text: string, conversation: string | null) => void;
  /** One of the shell's shortcuts, pressed in a page of a frame: does what it does here. */
  pressKey?: (key: ShellKey) => void;
};

export const ShellContext = createContext<ShellApi | null>(null);

export function useShell(): ShellApi {
  const api = useContext(ShellContext);
  if (!api) throw new Error("useShell outside the shell");
  return api;
}
