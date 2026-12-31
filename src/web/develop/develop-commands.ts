import type { ProjectSkill } from "../../space/develop/commands.ts";
import type { ChatFeatures } from "../../space/runtimes/types.ts";
import type { RuntimeCommand } from "./develop-composer-rules.ts";

/**
 * The Develop composer's `/` list (docs/develop.md#composer): the page's own commands, the slash
 * commands and skills the runtime reported (Claude Code's `initialize` answer, carried by a run's
 * `commands` event), and the project's skills read from `.claude/skills`. Nothing is listed that the
 * runtime did not name. Pure: tested in develop-commands.test.ts.
 */

/** The page's own commands: each acts at once, but `btw`, which waits for its question. */
export type PageCommand = "new" | "fork" | "btw" | "compact" | "clear-queue" | "stop" | "model" | "effort" | "permission" | "plan";
export const PAGE_COMMANDS: PageCommand[] = ["new", "fork", "btw", "compact", "clear-queue", "stop", "model", "effort", "permission", "plan"];

/** Why a page command cannot act now: a message key's tail (`develop.cmd.why.<reason>`). */
export type Reason = "running" | "noFork" | "noPlan" | "noCompact" | "noAside" | "notBegun";

export type CommandItem =
  | { kind: "page"; name: PageCommand; why?: Reason }
  | { kind: "runtime"; name: string; description: string; argumentHint: string }
  | { kind: "skill"; name: string; description: string; file: string };

/** What the page can do now, for its commands. */
export type PageState = {
  running: boolean;
  queued: number;
  /** The runtime's chat features (`chatFeatures`); undefined when not known yet. */
  features?: Partial<ChatFeatures>;
  /** The conversation has something in it. */
  begun: boolean;
  /** The shell can start a new session, fork this one. */
  canNew: boolean;
  canFork: boolean;
  /** The page can show a side question's answer. */
  canAside?: boolean;
  /** The runtime reported these (null: nothing reported yet). */
  runtime: RuntimeCommand[] | null;
};

/** Whether the runtime compacts on request: its features say so, or (a Space too old to tell) it reported the command. */
const compacts = (s: PageState) => s.features?.compact ?? s.runtime?.some((c) => c.name === "compact") ?? false;

/** Why a page command cannot act now; undefined when it can. */
export function whyNot(s: PageState, name: PageCommand): Reason | undefined {
  if (name === "fork") return s.features?.fork === false ? "noFork" : s.running ? "running" : undefined;
  if (name === "plan") return s.features?.plan === false ? "noPlan" : undefined;
  if (name === "compact") return !compacts(s) ? "noCompact" : !s.begun ? "notBegun" : undefined;
  if (name === "btw") return !s.features?.aside ? "noAside" : !s.begun ? "notBegun" : undefined;
  return undefined;
}

/** The page commands shown now, each with why it cannot act when it cannot. */
export function pageCommands(s: PageState): CommandItem[] {
  const hidden = (name: PageCommand): boolean => {
    if (name === "new") return !s.canNew;
    if (name === "fork") return !s.canFork;
    if (name === "clear-queue") return !s.queued;
    if (name === "stop") return !s.running;
    if (name === "effort") return s.features?.effort === false;
    // Offered only where the runtime can; typed all the same, the box says why not.
    if (name === "compact") return !compacts(s);
    if (name === "btw") return !s.features?.aside || !s.canAside;
    return false;
  };
  return PAGE_COMMANDS.filter((name) => !hidden(name)).map((name) => {
    const why = whyNot(s, name);
    return { kind: "page", name, ...(why ? { why } : {}) };
  });
}

/**
 * Every command for the list, before the query: the page's, then the runtime's (the page's own
 * name wins over the runtime's command of the same name, which the page sends itself where it
 * should, as Compact does), then the project's skills the runtime did not already name.
 */
export function allCommands(s: PageState, skills: ProjectSkill[]): CommandItem[] {
  const page = pageCommands(s);
  const own = new Set<string>(PAGE_COMMANDS);
  const runtime = (s.runtime ?? []).filter((c) => !own.has(c.name)).map((c): CommandItem => ({ kind: "runtime", ...c }));
  const named = new Set((s.runtime ?? []).map((c) => c.name));
  const files = skills.filter((k) => !named.has(k.name) && !own.has(k.name)).map((k): CommandItem => ({ kind: "skill", ...k }));
  return [...page, ...runtime, ...files];
}

const GROUP: Record<CommandItem["kind"], number> = { page: 0, runtime: 1, skill: 2 };

/**
 * The commands matching what follows the `/`, best first: a name that starts with it, then one
 * with a word that does, then one that holds it, then one whose description does; within a tier
 * the page's first, then by name. At most `limit`.
 */
export function matchCommands(items: CommandItem[], typed: string, describe: (c: CommandItem) => string = (c) => ("description" in c ? c.description : ""), limit = 60): CommandItem[] {
  const q = typed.replace(/^\//, "").trim().toLowerCase();
  const tierOf = (c: CommandItem): number => {
    if (!q) return 0;
    const n = c.name.toLowerCase();
    if (n.startsWith(q)) return 0;
    if (n.split(/[-_:.]/).some((w) => w.startsWith(q))) return 1;
    if (n.includes(q)) return 2;
    return describe(c).toLowerCase().includes(q) ? 3 : -1;
  };
  return items
    .map((c) => ({ c, t: tierOf(c) }))
    .filter((x) => x.t >= 0)
    .sort((a, b) => a.t - b.t || GROUP[a.c.kind] - GROUP[b.c.kind] || (a.c.kind === "page" && b.c.kind === "page" ? 0 : a.c.name.localeCompare(b.c.name)))
    .slice(0, limit)
    .map((x) => x.c);
}

/**
 * What picking a runtime command or a skill puts in the box, as the message's first word: Claude
 * Code and the Space harness read `/name` themselves (their commands and the project's skills alike); another runtime has no
 * slash commands, so a project skill becomes a sentence naming its file, which any agent can read.
 */
export function insertFor(c: Exclude<CommandItem, { kind: "page" }>, runtimeKind: string | undefined): string {
  if (c.kind === "runtime") return `/${c.name} `;
  return runtimeKind === "claude-code" || runtimeKind === "space-harness" ? `/${c.name} ` : `Follow the skill in ${c.file}: `;
}
