import { isFields } from "../decode.ts";
import { PERMISSION_MODES, type PermissionMode } from "../runtimes/types.ts";

/**
 * The manifest's `assistant:` section (docs/assistant.md#the-manifest): the assistant every page of the
 * app gets, served by the Space on the app's own origin under `/_space/assistant*`.
 *
 *   assistant:
 *     agent: planner          # required: one of this app's own agents
 *     placement: launcher     # launcher (the shared floating button, default) | inline (the page places it)
 *     permission: default     # the tier its turns run with: default (read-only) | acceptEdits | plan | bypassPermissions
 *     presets:                # at most 8 suggestions shown before the first message
 *       - { label: Plan today, prompt: Put today's tasks in order, send: true }
 *
 * The page can change none of it: the routes bind every turn to this agent and this tier.
 */

export const ASSISTANT_PLACEMENTS = ["launcher", "inline"] as const;
export type AssistantPlacement = (typeof ASSISTANT_PLACEMENTS)[number];
/** `default` is the chat route's own default: no permission mode, the headless read-only tier. */
export type AssistantPermission = "default" | PermissionMode;
export const ASSISTANT_PERMISSIONS: readonly AssistantPermission[] = ["default", ...PERMISSION_MODES];

export type AssistantPreset = { label: string; prompt: string; send: boolean };
export type AppAssistantSpec = { agent: string; placement: AssistantPlacement; permission: AssistantPermission; presets: AssistantPreset[] };
/** `i18n.<lang>.assistant`: the presets' text in that language, one entry per preset in the same order. */
export type AssistantI18n = { presets?: { label?: string; prompt?: string }[] };

export const PRESET_LIMITS = { count: 8, label: 40, prompt: 2000 } as const;

/** The section, checked against the app's agents: an unknown key, a wrong type or an agent the app does not declare is an error. */
export function parseAppAssistantSpec(raw: unknown, agents: readonly { name: string }[]): AppAssistantSpec {
  if (!isFields(raw)) throw new Error("assistant must be a mapping with agent / placement / permission / presets");
  for (const key of Object.keys(raw)) if (!["agent", "placement", "permission", "presets"].includes(key)) throw new Error(`assistant has unknown key "${key}"`);
  if (typeof raw.agent !== "string" || !raw.agent.trim()) throw new Error("assistant.agent is required: the name of one of this app's agents");
  const agent = raw.agent.trim();
  if (!agents.some((a) => a.name === agent)) throw new Error(`assistant.agent: no agent named "${agent}" is declared under agents`);
  const placement = raw.placement ?? "launcher";
  if (!(ASSISTANT_PLACEMENTS as readonly unknown[]).includes(placement)) throw new Error(`assistant.placement must be one of ${ASSISTANT_PLACEMENTS.join(", ")}`);
  const permission = raw.permission ?? "default";
  if (!(ASSISTANT_PERMISSIONS as readonly unknown[]).includes(permission)) throw new Error(`assistant.permission must be one of ${ASSISTANT_PERMISSIONS.join(", ")}`);
  const presets = raw.presets === undefined ? [] : raw.presets;
  if (!Array.isArray(presets)) throw new Error("assistant.presets must be a list of { label, prompt, send? }");
  if (presets.length > PRESET_LIMITS.count) throw new Error(`assistant.presets: at most ${PRESET_LIMITS.count}`);
  return { agent, placement: placement as AssistantPlacement, permission: permission as AssistantPermission, presets: presets.map((p, i) => parsePreset(p, `assistant.presets[${i}]`)) };
}

function parsePreset(raw: unknown, where: string): AssistantPreset {
  if (!isFields(raw)) throw new Error(`${where} must be a mapping with label / prompt / send`);
  for (const key of Object.keys(raw)) if (!["label", "prompt", "send"].includes(key)) throw new Error(`${where} has unknown key "${key}"`);
  const label = presetText(raw.label, `${where}.label`, PRESET_LIMITS.label, true);
  const prompt = presetText(raw.prompt, `${where}.prompt`, PRESET_LIMITS.prompt, true);
  if (raw.send !== undefined && typeof raw.send !== "boolean") throw new Error(`${where}.send must be true or false`);
  return { label: label!, prompt: prompt!, send: raw.send === true };
}

/** `i18n.<lang>.assistant`: `presets` lists the translations in the order of `assistant.presets`, at most as many. */
export function parseAssistantI18n(raw: unknown, ctx: string, spec: AppAssistantSpec | undefined): AssistantI18n | undefined {
  if (!spec) throw new Error(`${ctx}: there is no assistant section to translate`);
  if (!isFields(raw)) throw new Error(`${ctx} must be a mapping with presets`);
  for (const key of Object.keys(raw)) if (key !== "presets") throw new Error(`${ctx} has unknown key "${key}"`);
  if (raw.presets === undefined) return undefined;
  if (!Array.isArray(raw.presets)) throw new Error(`${ctx}.presets must be a list`);
  if (raw.presets.length > spec.presets.length) throw new Error(`${ctx}.presets: ${raw.presets.length} entries for ${spec.presets.length} presets`);
  const presets = raw.presets.map((p, i) => {
    const where = `${ctx}.presets[${i}]`;
    if (!isFields(p)) throw new Error(`${where} must be a mapping with label / prompt`);
    for (const key of Object.keys(p)) if (key !== "label" && key !== "prompt") throw new Error(`${where} has unknown key "${key}"`);
    const label = presetText(p.label, `${where}.label`, PRESET_LIMITS.label, false);
    const prompt = presetText(p.prompt, `${where}.prompt`, PRESET_LIMITS.prompt, false);
    return { ...(label !== undefined ? { label } : {}), ...(prompt !== undefined ? { prompt } : {}) };
  });
  return { presets };
}

function presetText(v: unknown, what: string, max: number, required: boolean): string | undefined {
  if (v === undefined || v === null) {
    if (required) throw new Error(`${what} is required`);
    return undefined;
  }
  if (typeof v !== "string" || !v.trim()) throw new Error(`${what} must be a non-empty string`);
  const s = v.trim();
  if ([...s].length > max) throw new Error(`${what} is longer than ${max} characters`);
  return s;
}
