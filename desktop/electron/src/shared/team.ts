/**
 * The Director's permission and model, as the thread's two pills show them. Both are settings of
 * the Director, a member of the Space's team (`GET /api/team`, `PUT /api/team`, docs/orders.md):
 * they apply to the Director as a whole, not to one thing.
 *
 * - The permission (`ask` / `edit` / `full`) is sent with every turn the Space starts from now on,
 *   in every thing.
 * - The model (`runtime/tier`, or null for the Director's default) is sent only when a thing's
 *   first turn starts a new conversation; a thing already started keeps the model it began with.
 *
 * Pure: the page's menus are built from the Space's own list (`options`), never from fixed names.
 */

export const PERMISSIONS = ["ask", "edit", "full"] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** A model the Director may take, as `/api/team` lists it. `unavailable`: why it cannot be chosen now. */
export type ModelOption = { value: string; runtime: string; tier: string; model: string; unavailable?: string };

export type TeamView = { permission: Permission; model: string | null; options: ModelOption[] };

export type TeamPatch = { permission: Permission } | { model: string | null };

const isPermission = (v: unknown): v is Permission => typeof v === "string" && (PERMISSIONS as readonly string[]).includes(v);

/** The Director's row of a `GET /api/team` answer; null when the answer has none. */
export function teamView(body: unknown): TeamView | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { members?: unknown; options?: unknown };
  const members = Array.isArray(b.members) ? b.members : [];
  const d = members.find((m) => m && typeof m === "object" && (m as { role?: unknown }).role === "director") as { permission?: unknown; model?: unknown } | undefined;
  if (!d || !isPermission(d.permission)) return null;
  const options: ModelOption[] = [];
  for (const o of Array.isArray(b.options) ? b.options : []) {
    if (!o || typeof o !== "object") continue;
    const x = o as Record<string, unknown>;
    if (typeof x.value !== "string" || typeof x.runtime !== "string" || typeof x.tier !== "string") continue;
    options.push({ value: x.value, runtime: x.runtime, tier: x.tier, model: typeof x.model === "string" ? x.model : x.tier, ...(typeof x.unavailable === "string" && x.unavailable ? { unavailable: x.unavailable } : {}) });
  }
  return { permission: d.permission, model: typeof d.model === "string" && d.model ? d.model : null, options };
}

/** The `PUT /api/team` body that changes only the Director's permission or model. */
export function teamBody(patch: TeamPatch): { members: [{ role: "director"; permission?: Permission; model?: string | null }] } {
  return { members: [{ role: "director", ...patch }] };
}

/** A patch from the page, checked: a permission the Space knows, or a model from its list (or null). */
export function asTeamPatch(v: unknown, options: readonly ModelOption[]): TeamPatch | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== 1) return null;
  if (keys[0] === "permission") return isPermission(o.permission) ? { permission: o.permission } : null;
  if (keys[0] === "model") {
    if (o.model === null) return { model: null };
    return typeof o.model === "string" && options.some((x) => x.value === o.model && !x.unavailable) ? { model: o.model } : null;
  }
  return null;
}

const RUNTIME_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", dsh: "DeepSeek", deepseek: "DeepSeek" };

/** A runtime's name as a group heading: the known ones spelled as their makers do, else as configured. */
export const runtimeName = (runtime: string) => RUNTIME_NAMES[runtime] ?? runtime;

/** A model id as a name: "fable" → "Fable"; ids with digits or dashes stay as the Space gives them. */
export const modelName = (model: string) => (/^[a-z]+$/.test(model) ? model[0]!.toUpperCase() + model.slice(1) : model);

export const TIERS = ["advanced", "intermediate", "junior", "basic"] as const;

/** The model menu: the default, then one group per runtime in the Space's order, strongest first. */
export function modelGroups(options: readonly ModelOption[]): { runtime: string; items: ModelOption[] }[] {
  const out: { runtime: string; items: ModelOption[] }[] = [];
  for (const o of options) {
    let g = out.find((x) => x.runtime === o.runtime);
    if (!g) out.push((g = { runtime: o.runtime, items: [] }));
    g.items.push(o);
  }
  const rank = (t: string) => {
    const i = (TIERS as readonly string[]).indexOf(t);
    return i < 0 ? TIERS.length : i;
  };
  for (const g of out) g.items.sort((a, b) => rank(a.tier) - rank(b.tier));
  return out;
}

/** What the model pill says: "默认" for null, else the chosen model's name (or the value when the list lacks it). */
export function modelLabel(view: Pick<TeamView, "model" | "options">): { kind: "default" } | { kind: "model"; name: string } {
  if (!view.model) return { kind: "default" };
  const o = view.options.find((x) => x.value === view.model);
  return { kind: "model", name: o ? modelName(o.model) : view.model };
}
