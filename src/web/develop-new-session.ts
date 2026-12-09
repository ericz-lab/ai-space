import { decodeValue, lenient, nullable, object, oneOf, optional, string } from "../space/decode.ts";
import type { ModelChoice } from "./api.ts";
import { PERMISSIONS, type Permission, type RuntimeFeatures } from "./develop-api.ts";
import { EFFORTS } from "./orders-rules.ts";

/**
 * The new-session dialog's model, effort and permission (docs/develop.md#the-page): the same choices
 * the composer's pills offer, with their defaults (Default model, Default effort, Ask), and the last
 * choice remembered per project in this browser. Pure: tested in develop-new-session.test.ts.
 */

export type SessionChoice = { model: string | null; effort: string | null; permission: Permission };

export const DEFAULT_CHOICE: SessionChoice = { model: null, effort: null, permission: "ask" };

/** Where the last choice for a project is kept (`localStorage`). */
export const choiceKey = (project: number) => `develop.newSession.${project}`;

const stored = object({ model: optional(nullable(string)), effort: optional(nullable(string)), permission: optional(lenient(oneOf(PERMISSIONS))) });

/**
 * A stored choice read back against what is offered now: a model no longer offered, an effort not
 * known, or a permission not known falls back to its default; nothing stored is the default.
 */
export function decodeChoice(raw: string | null, models: Pick<ModelChoice, "value">[]): SessionChoice {
  if (!raw) return { ...DEFAULT_CHOICE };
  try {
    const d = decodeValue(JSON.parse(raw), stored, "new session choice");
    const model = d.model && models.some((m) => m.value === d.model) ? d.model : null;
    const effort = d.effort && (EFFORTS as readonly string[]).includes(d.effort) ? d.effort : null;
    return { model, effort, permission: d.permission ?? "ask" };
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
  return { model: c.model, effort: features.effort ? c.effort : null, permission: c.permission === "plan" && !features.plan ? "ask" : c.permission };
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
