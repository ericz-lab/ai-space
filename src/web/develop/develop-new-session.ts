import { decodeValue, lenient, nullable, object, oneOf, optional, string } from "../../space/decode.ts";
import type { ModelChoice } from "../api.ts";
import { PERMISSIONS, type Permission, type ProjectView, type RuntimeFeatures, type SessionView } from "./develop-api.ts";
import { EFFORTS } from "../run-options.ts";

/**
 * The new-session dialog's where, model, effort and permission (docs/develop.md#the-page): the
 * checkout or a new worktree, then the same choices the composer's pills offer, with their defaults
 * (the checkout, Default model, Default effort, Ask), and the last choice remembered per project in
 * this browser; and which project a new session starts in, and which session the page reopens.
 * Pure: tested in develop-new-session.test.ts.
 */

export const WHERE = ["checkout", "worktree"] as const;
export type Where = (typeof WHERE)[number];

export type SessionChoice = { where: Where; model: string | null; effort: string | null; permission: Permission };

export const DEFAULT_CHOICE: SessionChoice = { where: "checkout", model: null, effort: null, permission: "ask" };

/** Where the last choice for a project is kept (`localStorage`). */
export const choiceKey = (project: number) => `develop.newSession.${project}`;

const stored = object({ where: optional(lenient(oneOf(WHERE))), model: optional(nullable(string)), effort: optional(nullable(string)), permission: optional(lenient(oneOf(PERMISSIONS))) });

/**
 * A stored choice read back against what is offered now: a model no longer offered, an effort not
 * known, or a where or permission not known falls back to its default; nothing stored is the default.
 */
export function decodeChoice(raw: string | null, models: Pick<ModelChoice, "value">[]): SessionChoice {
  if (!raw) return { ...DEFAULT_CHOICE };
  try {
    const d = decodeValue(JSON.parse(raw), stored, "new session choice");
    const model = d.model && models.some((m) => m.value === d.model) ? d.model : null;
    const effort = d.effort && (EFFORTS as readonly string[]).includes(d.effort) ? d.effort : null;
    return { where: d.where ?? "checkout", model, effort, permission: d.permission ?? "ask" };
  } catch {
    return { ...DEFAULT_CHOICE };
  }
}

export const encodeChoice = (c: SessionChoice) => JSON.stringify(c);

/** The runtime a model runs on: its choice's, else the `runtime/` before the model, else what Default stands for. */
export function runtimeOf(model: string | null, models: Pick<ModelChoice, "value" | "runtime">[], defaultModel: string): string {
  if (!model) return defaultModel;
  return models.find((m) => m.value === model)?.runtime ?? model.split("/")[0]!;
}

/**
 * What is sent: effort only where the runtime takes it, plan only where it has a plan mode (else
 * Ask, the default); features not known yet (the list not read) change nothing.
 */
export function fitChoice(c: SessionChoice, features: Pick<RuntimeFeatures, "effort" | "plan"> | undefined): SessionChoice {
  if (!features) return c;
  return { where: c.where, model: c.model, effort: features.effort ? c.effort : null, permission: c.permission === "plan" && !features.plan ? "ask" : c.permission };
}

/** The `POST /api/develop/sessions` fields of a choice: only what differs from the Server's defaults. */
export function choiceBody(c: SessionChoice): { model?: string; effort?: string; permission?: Permission } {
  return { ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}), ...(c.permission !== "ask" ? { permission: c.permission } : {}) };
}

/** The models grouped by runtime, in the order they are offered, as the composer's model menu groups them. */
export function modelGroups<M extends Pick<ModelChoice, "runtime">>(models: M[]): { runtime: string; models: M[] }[] {
  const out: { runtime: string; models: M[] }[] = [];
  for (const m of models) {
    const g = out.find((x) => x.runtime === m.runtime);
    if (g) g.models.push(m);
    else out.push({ runtime: m.runtime, models: [m] });
  }
  return out;
}

/** Where the project a new session starts in, and the session open last, are kept (`localStorage`). */
export const LAST_PROJECT_KEY = "develop.lastProject";
export const LAST_SESSION_KEY = "develop.lastSession";

/** A kept id read back: a positive integer, else nothing. */
export function storedId(raw: string | null): number | null {
  const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * The project the page's New session starts in: the one kept (the last one a session was made in or
 * the person picked) while it is listed and its folder is there; else the project of the session
 * active last; else the first project listed whose folder is there; none without one.
 */
export function startProject(projects: ProjectView[], sessions: Pick<SessionView, "projectId" | "lastActiveAt">[], kept: number | null): ProjectView | null {
  const usable = (id: number | null) => projects.find((p) => p.id === id && !p.missing) ?? null;
  const chosen = usable(kept);
  if (chosen) return chosen;
  const recent = [...sessions].sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt)).find((s) => usable(s.projectId));
  return (recent && usable(recent.projectId)) ?? projects.find((p) => !p.missing) ?? null;
}

/** The session the page opens again when it is shown with none open: the one open last, while it is listed. */
export const reopenSession = (sessions: Pick<SessionView, "id">[], kept: number | null): number | null => (kept !== null && sessions.some((s) => s.id === kept) ? kept : null);
