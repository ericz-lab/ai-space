// What the API sends, as the app page uses it.
export type Origin = { claudeSession?: string; codexThread?: string; spaceAgent?: string; cwd?: string; source?: string };
/** `kind`: the current version's page kind (src/kinds, web/kinds). */
/**
 * `id` is what the app page calls it by: its name, or `<machine>/<name>` for a page on another machine
 * (`peer`), which is shown here read only and whose `url` is this Space's view of it (sites.ts).
 */
export type Site = { id: string; peer?: string; name: string; url: string; visibility: "public" | "unlisted"; spa: boolean; current: number; versions: number; bytes: number; files: number; kind: string; /** Its own title, for a kind that has one. */ title?: string; updatedAt: string };
export type Version = { num: number; bytes: number; files: number; note: string; origin: Origin | null; createdAt: string; current: boolean; kind: string; edited?: boolean };
export type Rect = { x: number; y: number; w: number; h: number };
/**
 * A comment's target: an element or text in a framed page (or in a part of it), a whole part, the
 * whole page, or an item the page's kind owns (`key`, `label`, `detail` for the agent, `data` to
 * re-find it). See web/kinds/types.ts.
 */
export type Chip = {
  kind: "element" | "text" | "page" | "part" | "item";
  path: string; selector: string; tag?: string; text?: string; html?: string; quote?: string; x?: number; y?: number;
  part?: string; partTitle?: string; box?: Rect;
  key?: string; label?: string; detail?: string; data?: Record<string, unknown>;
};
export type Message = {
  id: number; site: string; thread: number | null; text: string; chips: Chip[]; status: "running" | "done" | "failed" | "stopped";
  reply: string; steps: string[]; mode: "continued" | "new" | null; agent: string | null; session: string | null;
  base: number; version: number | null; error: string; detail: string; createdAt: string; finishedAt: string | null;
};
export type Thread = { id: number; site: string; anchor: Chip; resolved: boolean; createdAt: string; resolvedAt: string | null };
export type Conversation = { mode: "continue" | "new" | "none"; agent: string | null; session: string | null };
export type ChatState = { messages: Message[]; threads: Thread[]; conversation: Conversation };
/** Another machine: whether its pages are listed, and why not. */
export type Machine = { name: string; state: "loading" | "ok" | "offline" | "old" | "refused" };
export type Config = { mode: "path" | "subdomain"; domain: string; example: string; maxSiteBytes: number; space: boolean };
