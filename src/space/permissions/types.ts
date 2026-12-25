/**
 * What an agent may do (docs/permissions.md), shared with the shell: one level and three
 * switches, set for the Space and, where it differs, for an agent, an app or a project.
 */

/** From the least free to the most; the order is the scale. */
export const LEVELS = ["plan", "ask", "edit", "full"] as const;
export type Level = (typeof LEVELS)[number];
/** The `permissionMode` a turn is asked for at each level (runtimes/types.ts `PERMISSION_MODES`); none: ask first. */
export const LEVEL_MODE = { plan: "plan", ask: undefined, edit: "acceptEdits", full: "bypassPermissions" } as const satisfies Record<Level, string | undefined>;

/** `children`: start other conversations; `apps`: make an app or install a changed one; `machines`: work on another machine. */
export const SWITCHES = ["children", "apps", "machines"] as const;
export type SwitchName = (typeof SWITCHES)[number];
export const SWITCH_VALUES = ["allow", "ask", "off"] as const;
export type SwitchValue = (typeof SWITCH_VALUES)[number];

export type ScopeKind = "space" | "agent" | "app" | "project";
/** `ref`: "" for the Space, `<app>/<agent>`, the app's name, or the Develop project's id. */
export type Scope = { kind: ScopeKind; ref: string };

/** What a scope sets itself; null: as the scope above it. */
export type Policy = { level: Level | null } & Record<SwitchName, SwitchValue | null>;

/** What holds for a turn, and the scope each value was set at. */
export type ResolvedPolicy = { level: Level } & Record<SwitchName, SwitchValue> & { from: Record<"level" | SwitchName, Scope> };

/** The Space's own values until the person changes them. */
export const DEFAULT_POLICY: { level: Level } & Record<SwitchName, SwitchValue> = { level: "ask", children: "allow", apps: "ask", machines: "ask" };

export const narrower = (a: Level, b: Level): Level => (LEVELS.indexOf(a) <= LEVELS.indexOf(b) ? a : b);

/** An agent, an app or a project a policy can be set for, as the page names it. `machine`: the peer it is on. */
export type PolicySubject = { scope: Scope; title: string; i18n?: Record<string, { title?: string; description?: string }>; icon: string | null; machine?: string };

/** `changed`: when the person set it, on the page or with "always" to an agent's question; null for a value ai-space came with or the team set. */
export type PolicyRow = PolicySubject & { policy: Policy; resolved: ResolvedPolicy; changed: { at: string; by: "settings" | "answer" } | null };

/** `GET /api/permissions`: the Space's values, the scopes that differ, every scope that could, and the other machines' names. */
export type PermissionsView = {
  ok: true;
  space: ResolvedPolicy;
  exceptions: PolicyRow[];
  choices: PolicySubject[];
  machines: string[];
};
