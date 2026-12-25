/**
 * What an agent may do (docs/unified-shell.md#permissions), shared with the shell: one level and three
 * switches, set for the Space and, where it differs, for an agent, an app or a project.
 */

/** From the least free to the most; the order is the scale. */
export const LEVELS = ["plan", "ask", "edit", "full"] as const;
export type Level = (typeof LEVELS)[number];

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

export type PolicyRow = { scope: Scope; title: string; icon: string | null; policy: Policy; resolved: ResolvedPolicy };

/** `GET /api/permissions`: the Space's values, the scopes that differ, and every scope that could. */
export type PermissionsView = {
  ok: true;
  space: ResolvedPolicy;
  exceptions: PolicyRow[];
  choices: { scope: Scope; title: string; icon: string | null }[];
};
