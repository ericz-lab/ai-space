import { isHarnessAppCli } from "./discover.ts";
import { RUNTIMES_FILE, parseRuntimesYaml, runtimesFromEnv } from "./config.ts";
import { MAGPIE_CALLER_KEY, usesGateway } from "./magpie.ts";
import { MODEL_TIERS, RUNTIME_NAME_PATTERN, type RuntimeSpec, type RuntimesConfig, type TierModels } from "./types.ts";

/**
 * The edits of `runtimes.yaml` that ai-space makes itself (docs/runtimes.md): a runtime added from the
 * panel or `space setup` (an agent CLI found here, magpie, the built-in model gateway) and a runtime's
 * tier pins. The file is edited as text, never re-serialized, so the operator's comments stay; every
 * edit is checked by parsing the result, and refused when the file's shape is one it does not handle.
 * The routes that call them are model/inventory.ts and gateway/settings.ts.
 */

/**
 * runtimes.yaml with one more runtime for a CLI found here: its absolute path (the service's PATH
 * may not have it), under the CLI's name or the next free `<cli>-2`. The text is edited, not
 * re-serialized, so the operator's comments stay; the result must parse with the new runtime in it.
 * When the workspace has no file, it starts from the runtimes the environment describes.
 */
export function addRuntimeText(current: string | undefined, entry: { cli: string; kind: string; path: string }, env: Record<string, string | undefined> = process.env): { text: string; name: string } {
  const text = current ?? envRuntimesText(runtimesFromEnv(env));
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^runtimes:\s*(#.*)?$/.test(l));
  if (at < 0) throw new Error(`${RUNTIMES_FILE} has no block-style runtimes: mapping to add to; add the runtime by hand`);
  const { config } = parseRuntimesYaml(text, env);
  // Added earlier and not running yet: the file already has it, a restart is what is missing.
  const pending = config.runtimes.find((r) => r.kind === entry.kind);
  if (current !== undefined && pending) throw new Error(`${RUNTIMES_FILE} already has a ${entry.kind} runtime (${pending.name}); restart ai-space to use it`);
  const taken = new Set(config.runtimes.map((r) => r.name));
  let name = entry.cli;
  for (let i = 2; taken.has(name); i++) name = `${entry.cli}-${i}`;
  if (!RUNTIME_NAME_PATTERN.test(name)) throw new Error(`invalid runtime name ${name}`);
  const child = lines.slice(at + 1).find((l) => l.trim() && !l.trim().startsWith("#"));
  const indent = /^(\s+)/.exec(child ?? "")?.[1] ?? "  ";
  const block = [`${indent}${name}:`, `${indent}${indent}kind: ${entry.kind}`, `${indent}${indent}bin: [${JSON.stringify(entry.path)}]`];
  if (entry.kind === "deepseek-harness" && isHarnessAppCli(entry.path)) block.push(`${indent}${indent}provider: deepseek-account`);
  lines.splice(at + 1, 0, ...block);
  const next = lines.join("\n");
  const parsed = parseRuntimesYaml(next, env);
  if (!parsed.config.runtimes.some((r) => r.name === name && r.kind === entry.kind)) throw new Error(`the new ${RUNTIMES_FILE} does not carry runtime ${name}`);
  return { text: next, name };
}

/**
 * runtimes.yaml with a runtime that answers through magpie, as `magpie` or the next free `magpie-<n>`:
 * Claude Code through the gateway when `claude` is its path (chat, agent tasks and answers, with
 * tools), else the gateway's Messages API (answers only), whose caller key goes in `.env` as
 * MAGPIE_API_KEY. The API form needs a pin for each tier it serves; Claude Code's unpinned tiers
 * are the CLI's own models.
 */
export function addMagpieRuntimeText(current: string | undefined, entry: { url: string; models: TierModels; claude?: string }, env: Record<string, string | undefined> = process.env): { text: string; name: string; envUpdates: Record<string, string> } {
  const text = current ?? envRuntimesText(runtimesFromEnv(env));
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^runtimes:\s*(#.*)?$/.test(l));
  if (at < 0) throw new Error(`${RUNTIMES_FILE} has no block-style runtimes: mapping to add to; add the runtime by hand`);
  const { config } = parseRuntimesYaml(text, { ...env, MAGPIE_API_KEY: env.MAGPIE_API_KEY || MAGPIE_CALLER_KEY });
  const already = config.runtimes.find((r) => usesGateway(r, entry.url));
  if (current !== undefined && already) throw new Error(`${RUNTIMES_FILE} already has runtime ${already.name} through magpie; restart ai-space to use it`);
  const taken = new Set(config.runtimes.map((r) => r.name));
  let name = "magpie";
  for (let i = 2; taken.has(name); i++) name = `magpie-${i}`;
  const child = lines.slice(at + 1).find((l) => l.trim() && !l.trim().startsWith("#"));
  const i1 = /^(\s+)/.exec(child ?? "")?.[1] ?? "  ";
  const i2 = i1 + i1;
  const block = [`${i1}${name}:`];
  const envUpdates: Record<string, string> = {};
  if (entry.claude) {
    block.push(`${i2}# Claude Code answering through magpie: GLM, Kimi, MiniMax and the other providers magpie holds (docs/model-gateway.md#magpie)`, `${i2}kind: claude-code`, `${i2}bin: [${JSON.stringify(entry.claude)}]`, `${i2}magpie: ${entry.url}`);
  } else {
    block.push(`${i2}# magpie's Messages API: answers only, no tools or chat (docs/model-gateway.md#magpie)`, `${i2}kind: anthropic-api`, `${i2}url: ${entry.url}/v1/messages`, `${i2}apiKeyEnv: MAGPIE_API_KEY`);
    if (!env.MAGPIE_API_KEY?.trim()) envUpdates.MAGPIE_API_KEY = MAGPIE_CALLER_KEY;
  }
  // Claude Code's tiers left out are the CLI's own; set them later in Settings → Models.
  if (MODEL_TIERS.some((t) => entry.models[t])) block.push(`${i2}models:`);
  for (const tier of MODEL_TIERS) if (entry.models[tier]) block.push(`${i2}${i1}${tier}: ${JSON.stringify(entry.models[tier])}`);
  lines.splice(at + 1, 0, ...block);
  const next = lines.join("\n");
  const parsed = parseRuntimesYaml(next, { ...env, ...envUpdates });
  if (!parsed.config.runtimes.some((r) => r.name === name)) throw new Error(`the new ${RUNTIMES_FILE} does not carry runtime ${name}`);
  return { text: next, name, envUpdates };
}

/**
 * runtimes.yaml with a runtime's `models:` set to `models` (an empty one removes it). The text is
 * edited, not re-serialized, so the operator's comments stay; the result must parse with exactly
 * these pins on that runtime and every other runtime as it was, or nothing is written.
 */
export function setTierPinsText(current: string, runtime: string, models: TierModels, env: Record<string, string | undefined> = process.env): string {
  const lines = current.split("\n");
  const content = (l: string) => l.trim() !== "" && !l.trim().startsWith("#");
  const indent = (l: string) => /^(\s*)/.exec(l)![1]!.length;
  const at = lines.findIndex((l) => /^runtimes:\s*(#.*)?$/.test(l));
  if (at < 0) throw new Error(`${RUNTIMES_FILE} has no block-style runtimes: mapping; set the models by hand`);
  let start = -1;
  let i1 = -1;
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (!content(l)) continue;
    const ind = indent(l);
    if (ind === 0) break;
    if (i1 < 0) i1 = ind;
    const m = /^\s*(["']?)([A-Za-z0-9._-]+)\1:\s*(#.*)?$/.exec(l);
    if (ind === i1 && m?.[2] === runtime) {
      start = i;
      break;
    }
  }
  if (start < 0) throw new Error(`${RUNTIMES_FILE} has no block-style runtime ${runtime}; set its models by hand`);
  let end = start + 1;
  let lastContent = start;
  for (; end < lines.length; end++) {
    const l = lines[end]!;
    if (!content(l)) continue;
    if (indent(l) <= i1) break;
    lastContent = end;
  }
  const childAt = lines.slice(start + 1, lastContent + 1).find(content);
  const i2 = childAt ? indent(childAt) : i1 * 2;
  const pad2 = " ".repeat(i2);
  const pad3 = " ".repeat(i2 + (i2 - i1 || 2));
  const block = MODEL_TIERS.some((t) => models[t]) ? [`${pad2}models:`, ...MODEL_TIERS.filter((t) => models[t]).map((t) => `${pad3}${t}: ${JSON.stringify(models[t])}`)] : [];
  let from = -1;
  let to = -1;
  for (let i = start + 1; i <= lastContent; i++) {
    const l = lines[i]!;
    if (content(l) && indent(l) === i2 && /^\s*models:/.test(l)) {
      from = i;
      to = i;
      for (let j = i + 1; j <= lastContent; j++) {
        if (!content(lines[j]!)) continue;
        if (indent(lines[j]!) <= i2) break;
        to = j;
      }
      break;
    }
  }
  if (from >= 0) lines.splice(from, to - from + 1, ...block);
  else lines.splice(lastContent + 1, 0, ...block);
  const next = lines.join("\n");
  const before = parseRuntimesYaml(current, env).config;
  const after = parseRuntimesYaml(next, env).config;
  const want = JSON.stringify(Object.fromEntries(MODEL_TIERS.filter((t) => models[t]).map((t) => [t, models[t]])));
  const got = after.runtimes.find((r) => r.name === runtime);
  const pinsOf = (r: RuntimeSpec | undefined) => JSON.stringify(Object.fromEntries(MODEL_TIERS.filter((t) => r?.models?.[t]).map((t) => [t, r!.models![t]])));
  const others = (c: RuntimesConfig) => JSON.stringify({ ...c, runtimes: c.runtimes.map((r) => (r.name === runtime ? { ...r, models: undefined } : r)) });
  if (!got || pinsOf(got) !== want || others(before) !== others(after)) throw new Error(`could not set the models of ${runtime} in ${RUNTIMES_FILE} safely; set them by hand`);
  return next;
}

/**
 * runtimes.yaml with a runtime through the built-in model gateway (docs/model-gateway.md#runtimes):
 * Claude Code at `claude` (chat, agent tasks and answers, with tools) named `gateway`, or the
 * Messages API (answers and pictures) named `gateway-api`, or the next free `-<n>`. Its tiers are
 * the gateway's, so it pins none. Edited as text like the others; it must parse with the new runtime.
 */
export function addGatewayRuntimeText(current: string | undefined, entry: { kind: "claude-code" | "anthropic-api"; claude?: string }, env: Record<string, string | undefined> = process.env): { text: string; name: string } {
  const text = current ?? envRuntimesText(runtimesFromEnv(env));
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^runtimes:\s*(#.*)?$/.test(l));
  if (at < 0) throw new Error(`${RUNTIMES_FILE} has no block-style runtimes: mapping to add to; add the runtime by hand`);
  const { config } = parseRuntimesYaml(text, env);
  const taken = new Set(config.runtimes.map((r) => r.name));
  const base = entry.kind === "claude-code" ? "gateway" : "gateway-api";
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
  const child = lines.slice(at + 1).find((l) => l.trim() && !l.trim().startsWith("#"));
  const i1 = /^(\s+)/.exec(child ?? "")?.[1] ?? "  ";
  const i2 = i1 + i1;
  const block = [`${i1}${name}:`];
  if (entry.kind === "claude-code") {
    if (!entry.claude) throw new Error("Claude Code was not found on this machine");
    block.push(`${i2}# Claude Code through the built-in model gateway: its tiers are the gateway's (Settings → Gateway, docs/model-gateway.md)`, `${i2}kind: claude-code`, `${i2}bin: [${JSON.stringify(entry.claude)}]`, `${i2}gateway: space`);
  } else block.push(`${i2}# The built-in model gateway's Messages API: answers and pictures, no tools or chat (docs/model-gateway.md)`, `${i2}kind: anthropic-api`, `${i2}gateway: space`);
  lines.splice(at + 1, 0, ...block);
  const next = lines.join("\n");
  const parsed = parseRuntimesYaml(next, env);
  if (!parsed.config.runtimes.some((r) => r.name === name && r.kind === entry.kind)) throw new Error(`the new ${RUNTIMES_FILE} does not carry runtime ${name}`);
  return { text: next, name };
}

/** The environment's runtimes as a file, so writing one keeps what the space runs today. Keys stay in the environment. */
function envRuntimesText(config: RuntimesConfig): string {
  const out = ["# Written by ai-space when a runtime was added from the panel; it replaces SPACE_MODEL_* (docs/runtimes.md).", ...(config.default ? [`default: ${config.default}`] : []), "runtimes:"];
  for (const r of config.runtimes) {
    out.push(`  ${r.name}:`, `    kind: ${r.kind}`);
    if (r.kind === "claude-code") {
      if (r.bin.length) out.push(`    bin: ${JSON.stringify(r.bin)}`);
      if (r.sshHost) out.push(`    ssh: ${r.sshHost}`);
      if (r.chatArgs.length) out.push(`    chatArgs: ${JSON.stringify(r.chatArgs)}`);
    } else if (r.kind === "anthropic-api") out.push("    apiKeyEnv: SPACE_MODEL_API_KEY", ...(r.apiUrl ? [`    url: ${r.apiUrl}`] : []));
  }
  return out.join("\n") + "\n";
}
