import { DEFAULT_IMAGE_SYSTEM, DEFAULT_IMAGE_TIMEOUT_MS, type ImageRunInput, MAX_IMAGE_PROMPT_CHARS, DEFAULT_MAX_TOKENS, DEFAULT_MODEL, DEFAULT_SYSTEM, DEFAULT_TIMEOUT_MS, MAX_PROMPT_CHARS, MAX_SYSTEM_CHARS, MAX_THINKING_TOKENS, MAX_TIMEOUT_MS, MODEL_PATTERN, type RunInput, TAG_PATTERN, TOOL_PATTERN, WINDOWS, type Window } from "./types.ts";
import { PERMISSION_MODES, type PermissionMode } from "../runtimes/types.ts";

/**
 * Validation of what comes over the API. Strict like manifests: an unknown
 * shape is rejected with the reason, never coerced.
 */

export function parseRunInput(body: Record<string, unknown>, defaults: { model?: string } = {}): RunInput {
  if (typeof body.prompt !== "string" || !body.prompt.trim()) throw new Error("prompt is required");
  if (body.prompt.length > MAX_PROMPT_CHARS) throw new Error(`prompt is longer than ${MAX_PROMPT_CHARS} characters`);

  const mode = body.mode;
  if (mode !== undefined && mode !== "slim" && mode !== "full") throw new Error("mode must be slim or full");
  let system = mode === "full" ? "" : DEFAULT_SYSTEM;
  if (body.system !== undefined) {
    if (typeof body.system !== "string" || !body.system.trim()) throw new Error("system must be a non-empty string");
    if (body.system.length > MAX_SYSTEM_CHARS) throw new Error(`system is longer than ${MAX_SYSTEM_CHARS} characters`);
    system = body.system;
  }

  const model = body.model === undefined ? (defaults.model ?? DEFAULT_MODEL) : body.model;
  if (typeof model !== "string" || !MODEL_PATTERN.test(model)) throw new Error("model must be a model alias or id (letters, digits, . _ : -; after a / also / @ +)");

  const tag = body.tag === undefined ? "other" : body.tag;
  if (typeof tag !== "string" || !TAG_PATTERN.test(tag)) throw new Error("tag must match [a-z0-9][a-z0-9._-]{0,63}");

  let tools: string[] = [];
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || !body.tools.every((t) => typeof t === "string")) throw new Error("tools must be an array of strings");
    tools = (body.tools as string[]).map((t) => t.trim()).filter(Boolean);
    for (const t of tools) if (!TOOL_PATTERN.test(t)) throw new Error(`invalid tool name: ${t}`);
    if (tools.length > 20) throw new Error("at most 20 tools");
  }

  if (mode === "slim" && tools.length) throw new Error("slim mode does not support tools; use full mode");

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (body.timeoutMs !== undefined) {
    if (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0) throw new Error("timeoutMs must be a positive number");
    timeoutMs = Math.min(Math.round(body.timeoutMs), MAX_TIMEOUT_MS);
  }

  let maxTokens = DEFAULT_MAX_TOKENS;
  if (body.maxTokens !== undefined) {
    if (typeof body.maxTokens !== "number" || !Number.isInteger(body.maxTokens) || body.maxTokens <= 0) throw new Error("maxTokens must be a positive integer");
    maxTokens = Math.min(body.maxTokens, 128_000);
  }

  let thinking: number | undefined;
  if (body.thinking !== undefined) {
    if (typeof body.thinking !== "number" || !Number.isInteger(body.thinking) || body.thinking < 0) throw new Error("thinking must be a non-negative integer (0 turns thinking off)");
    thinking = Math.min(body.thinking, MAX_THINKING_TOKENS);
  }

  const permissionMode = body.permissionMode;
  if (permissionMode !== undefined) {
    if (typeof permissionMode !== "string" || !(PERMISSION_MODES as readonly string[]).includes(permissionMode)) throw new Error(`permissionMode must be one of ${PERMISSION_MODES.join(", ")}`);
    if (mode !== "full") throw new Error("permissionMode requires full mode");
  }

  const serviceTier = body.serviceTier;
  if (serviceTier !== undefined && serviceTier !== "priority" && serviceTier !== "default") throw new Error("serviceTier must be priority or default");
  return { prompt: body.prompt, system, model, tag, tools, timeoutMs, maxTokens, ...(mode !== undefined ? { mode } : {}), ...(thinking !== undefined ? { thinking } : {}), ...(serviceTier !== undefined ? { serviceTier } : {}), ...(permissionMode !== undefined ? { permissionMode: permissionMode as PermissionMode } : {}) };
}

/** `POST /api/model/image`: a prompt, optional system, model, tag and timeout; the images are parsed apart. */
export function parseImageInput(body: Record<string, unknown>, defaults: { model?: string } = {}): Omit<ImageRunInput, "files"> {
  if (typeof body.prompt !== "string" || !body.prompt.trim()) throw new Error("prompt is required");
  if (body.prompt.length > MAX_IMAGE_PROMPT_CHARS) throw new Error(`prompt is longer than ${MAX_IMAGE_PROMPT_CHARS} characters`);
  let system = DEFAULT_IMAGE_SYSTEM;
  if (body.system !== undefined) {
    if (typeof body.system !== "string" || !body.system.trim()) throw new Error("system must be a non-empty string");
    if (body.system.length > MAX_SYSTEM_CHARS) throw new Error(`system is longer than ${MAX_SYSTEM_CHARS} characters`);
    system = body.system;
  }
  const model = body.model === undefined ? (defaults.model ?? DEFAULT_MODEL) : body.model;
  if (typeof model !== "string" || !MODEL_PATTERN.test(model)) throw new Error("model must be a model alias or id (letters, digits, . _ : -; after a / also / @ +)");
  const tag = body.tag === undefined ? "image" : body.tag;
  if (typeof tag !== "string" || !TAG_PATTERN.test(tag)) throw new Error("tag must match [a-z0-9][a-z0-9._-]{0,63}");
  let timeoutMs = DEFAULT_IMAGE_TIMEOUT_MS;
  if (body.timeoutMs !== undefined) {
    if (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0) throw new Error("timeoutMs must be a positive number");
    timeoutMs = Math.min(Math.round(body.timeoutMs), MAX_TIMEOUT_MS);
  }
  return { prompt: body.prompt, system, model, tag, timeoutMs };
}

export function parseWindow(raw: string | null | undefined): Window {
  if (raw === null || raw === undefined || raw === "") return "24h";
  if ((WINDOWS as readonly string[]).includes(raw)) return raw as Window;
  throw new Error(`window must be one of ${WINDOWS.join(", ")}`);
}
