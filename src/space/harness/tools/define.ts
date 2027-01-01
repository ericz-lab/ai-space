import { fieldsOrNull } from "../../decode.ts";
import type { Access, JsonSchema, Tool, ToolContext, ToolOutcome } from "../types.ts";

/**
 * A tool from one description of its parameters: the schema the model reads and the check of what it sends come from
 * the same place. Models get small things wrong (a number as text, `null` for nothing, a key of another harness, the
 * whole input as JSON text); what has one meaning is repaired, the rest is refused in words that say what to send.
 */
export type Param = {
  type: "string" | "integer" | "boolean";
  about: string;
  required?: boolean;
  values?: readonly string[];
  min?: number;
  max?: number;
  /** Names other harnesses give it. */
  also?: readonly string[];
  /** Said when it is missing: why that happens and what to do. */
  missing?: string;
  /** A last repair of the checked value (seconds given for milliseconds). */
  fix?(value: never): unknown;
};
type Params = Record<string, Param>;
type Value<P extends Param> = P["values"] extends readonly (infer V)[] ? V : P["type"] extends "string" ? string : P["type"] extends "integer" ? number : boolean;
export type InputOf<P extends Params> = { [K in keyof P as P[K]["required"] extends true ? K : never]: Value<P[K]> } & { [K in keyof P as P[K]["required"] extends true ? never : K]?: Value<P[K]> };

type Definition<P extends Params> = {
  name: string;
  /** As a function: for an agent that has the tools it says yes to. */
  description: string | ((has: (tool: string) => boolean) => string);
  params: P;
  /** What one parameter cannot tell alone: undefined when the input is fine, else what is wrong with it. */
  check?(input: InputOf<P>): string | undefined;
  access(input: InputOf<P>, ctx: ToolContext): Access;
  /** May run beside other such calls: always, or when it says so for the input. */
  parallel?: true | ((input: InputOf<P>) => boolean);
  run(input: InputOf<P>, ctx: ToolContext): Promise<ToolOutcome>;
};

function schemaOf(params: Params): JsonSchema {
  const properties: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(params)) {
    properties[name] = { type: p.type, description: p.about, ...(p.values ? { enum: p.values } : {}), ...(p.min !== undefined ? { minimum: p.min } : {}), ...(p.max !== undefined ? { maximum: p.max } : {}) };
  }
  return { type: "object", properties, required: Object.keys(params).filter((k) => params[k]!.required), additionalProperties: false };
}

const shown = (v: unknown) => {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
};

/** One value as its parameter wants it; a string is what is wrong with it. */
function repaired(raw: unknown, p: Param): { value: unknown } | string {
  if (p.type === "boolean") {
    if (typeof raw === "boolean") return { value: raw };
    const word = String(raw).trim().toLowerCase();
    if (["true", "yes", "1"].includes(word)) return { value: true };
    if (["false", "no", "0", ""].includes(word)) return { value: false };
    return `must be true or false, not ${shown(raw)}`;
  }
  if (p.type === "integer") {
    const n = typeof raw === "string" && raw.trim() ? Number(raw.trim().replace(/[,_]/g, "")) : raw;
    if (typeof n !== "number" || !Number.isFinite(n)) return `must be a number, not ${shown(raw)}`;
    return { value: Math.min(p.max ?? Number.MAX_SAFE_INTEGER, Math.max(p.min ?? Number.MIN_SAFE_INTEGER, Math.round(n))) };
  }
  // A JSON file's content is sometimes sent as the object itself.
  const text = typeof raw === "string" ? raw : typeof raw === "object" ? JSON.stringify(raw, null, 2) : String(raw);
  if (p.values && !p.values.includes(text)) return `must be one of ${p.values.join(", ")}, not ${shown(raw)}`;
  return { value: text };
}

function inputFields(input: unknown): Record<string, unknown> | null {
  if (typeof input !== "string") return fieldsOrNull(input ?? {});
  try {
    return fieldsOrNull(JSON.parse(input));
  } catch {
    return null;
  }
}

export function parseInput<const P extends Params>(tool: string, params: P, input: unknown): { ok: true; input: InputOf<P> } | { ok: false; error: string } {
  const fields = inputFields(input);
  if (!fields) return { ok: false, error: `${tool} takes a JSON object with ${Object.keys(params).join(", ")}, not ${shown(input)}.` };
  const out: Record<string, unknown> = {};
  const wrong: string[] = [];
  for (const [name, p] of Object.entries(params)) {
    const key = [name, ...(p.also ?? [])].find((k) => fields[k] !== undefined && fields[k] !== null);
    const raw = key === undefined ? undefined : fields[key];
    // "" for an optional parameter means that it was left out.
    if (raw === undefined || (raw === "" && !p.required)) {
      if (p.required) wrong.push(`${name} is missing${p.missing ? `: ${p.missing}` : ` (${p.about.replace(/\.$/, "")})`}`);
      continue;
    }
    const value = repaired(raw, p);
    if (typeof value === "string") wrong.push(`${name} ${value}`);
    else out[name] = p.fix ? p.fix(value.value as never) : value.value;
  }
  if (wrong.length) return { ok: false, error: `${tool} was not run. ${wrong.join("; ")}.` };
  return { ok: true, input: out as InputOf<P> };
}

/** What was sent under names the tool does not have, as models do that know another harness: left out in silence, a longer timeout or a range of lines would seem to have counted. Nothing, or false, asks for nothing. */
function unknownIn(params: Params, input: unknown): string {
  const known = new Set(Object.entries(params).flatMap(([name, p]) => [name, ...(p.also ?? [])]));
  const names = Object.entries(inputFields(input) ?? {}).flatMap(([name, v]) => (known.has(name) || v === undefined || v === null || v === "" || v === false ? [] : [name.slice(0, 60)]));
  return names.length ? `no parameter ${names.slice(0, 5).map((n) => `"${n}"`).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}` : "";
}

export function defineTool<const P extends Params>(def: Definition<P>): Tool {
  const { description } = def;
  return {
    name: def.name,
    ...(typeof description === "string" ? { description } : { description: description(() => true), describe: description }),
    schema: schemaOf(def.params),
    parse(input) {
      const parsed = parseInput(def.name, def.params, input), unknown = unknownIn(def.params, input);
      if (!parsed.ok) return unknown ? { ok: false, error: `${parsed.error} It has ${unknown}.` } : parsed;
      const wrong = def.check?.(parsed.input);
      if (wrong) return { ok: false, error: `${def.name} was not run. ${wrong}` };
      return unknown ? { ...parsed, note: `${def.name} has ${unknown}, so that was ignored. It takes ${Object.keys(def.params).join(", ")}.` } : parsed;
    },
    access: (input, ctx) => def.access(input as InputOf<P>, ctx),
    ...(def.parallel ? { parallel: (input: unknown) => def.parallel === true || !!def.parallel?.(input as InputOf<P>) } : {}),
    run: (input, ctx) => def.run(input as InputOf<P>, ctx),
  };
}

/** The lines of a description, without those that are false. */
export const lines = (...all: (string | false)[]): string => all.filter((l) => l !== false).join("\n");

export const failed = (content: string, detail?: unknown): ToolOutcome => ({ content, isError: true, ...(detail === undefined ? {} : { detail }) });
