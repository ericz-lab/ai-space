import { DEFAULT_POLICY, type PermissionsView, type Policy, type PolicyRow, type PolicySubject, type ResolvedPolicy, SWITCHES, type Scope } from "../../space/permissions/types.ts";

/** What the permissions page works out itself (Permissions.tsx): a change shown before the Server answers, and what a row says about its values. */

export type Field = keyof Policy;
export const FIELDS: readonly Field[] = ["level", ...SWITCHES];
const SPACE: Scope = { kind: "space", ref: "" };

export const scopeKey = (s: Scope): string => `${s.kind}:${s.ref}`;
const same = (a: Scope, b: Scope) => scopeKey(a) === scopeKey(b);

/** What a scope gets when it sets nothing: its app's values where that is an exception, else the Space's. */
export function above(view: PermissionsView, scope: Scope): ResolvedPolicy {
  const parts = scope.ref.split("/");
  const app = scope.kind === "agent" && parts.length === 2 ? view.exceptions.find((e) => same(e.scope, { kind: "app", ref: parts[0]! })) : undefined;
  return app?.resolved ?? view.space;
}

function over(policy: Policy, scope: Scope, up: ResolvedPolicy): ResolvedPolicy {
  const from = { ...up.from };
  for (const f of FIELDS) if (policy[f] !== null) from[f] = scope;
  return { level: policy.level ?? up.level, children: policy.children ?? up.children, apps: policy.apps ?? up.apps, machines: policy.machines ?? up.machines, from };
}

export const setsNothing = (p: Policy): boolean => FIELDS.every((f) => p[f] === null);

/** A subject with nothing of its own yet, as a row of the page. */
export const plainRow = (view: PermissionsView, subject: PolicySubject): PolicyRow => ({
  ...subject,
  policy: { level: null, children: null, apps: null, machines: null },
  resolved: above(view, subject.scope),
  changed: null,
});

/** The view as it will be once `patch` is saved for `subject`, or for the Space (null). */
export function changed(view: PermissionsView, subject: PolicySubject | null, patch: Partial<Policy>, now: Date): PermissionsView {
  let next = view;
  if (!subject) {
    const d = (f: Exclude<Field, "level">) => (patch[f] === undefined ? view.space[f] : (patch[f] ?? DEFAULT_POLICY[f]));
    const level = patch.level === undefined ? view.space.level : (patch.level ?? DEFAULT_POLICY.level);
    next = { ...view, space: { level, children: d("children"), apps: d("apps"), machines: d("machines"), from: { level: SPACE, children: SPACE, apps: SPACE, machines: SPACE } } };
  } else {
    const at = view.exceptions.findIndex((e) => same(e.scope, subject.scope));
    const old = view.exceptions[at] ?? plainRow(view, subject);
    const row: PolicyRow = { ...old, policy: { ...old.policy, ...patch }, changed: { at: now.toISOString(), by: "settings" } };
    const rest = view.exceptions.filter((_, i) => i !== at);
    const gone = setsNothing(row.policy);
    next = {
      ...view,
      exceptions: gone ? rest : at < 0 ? [...rest, row] : view.exceptions.map((e, i) => (i === at ? row : e)),
      choices: gone ? [...view.choices.filter((c) => !same(c.scope, subject.scope)), subject] : view.choices.filter((c) => !same(c.scope, subject.scope)),
    };
  }
  // Apps first: an agent's values may come from its app's.
  const apps = next.exceptions.map((e) => (e.scope.kind === "app" ? { ...e, resolved: over(e.policy, e.scope, next.space) } : e));
  const settled = { ...next, exceptions: apps };
  return { ...settled, exceptions: apps.map((e) => ({ ...e, resolved: over(e.policy, e.scope, above(settled, e.scope)) })) };
}

/** The Server's answer with the rows where they stood: the one just changed does not move away from the person. */
export function inPlace(shownNow: PermissionsView, answer: PermissionsView): PermissionsView {
  const order = shownNow.exceptions.map((e) => scopeKey(e.scope));
  const at = (e: PolicyRow) => (order.indexOf(scopeKey(e.scope)) + 1 || order.length + 1);
  return { ...answer, exceptions: [...answer.exceptions].sort((a, b) => at(a) - at(b)) };
}

/** The value a closed row shows: the level when it sets one, else its first switch; and how many more it sets. */
export function shown(policy: Policy): { field: Field; more: number } | null {
  const set = FIELDS.filter((f) => policy[f] !== null);
  return set[0] ? { field: set[0], more: set.length - 1 } : null;
}
