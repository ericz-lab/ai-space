import { isHarnessAppCli } from "./discover.ts";
import { RUNTIMES_FILE, parseRuntimesYaml, runtimesFromEnv } from "./config.ts";
import { RUNTIME_NAME_PATTERN, type RuntimesConfig } from "./types.ts";

/**
 * The edits of `runtimes.yaml` that ai-space makes itself (docs/runtimes.md): a runtime added from the
 * panel (an agent CLI found here, or one through the built-in model gateway). The file is edited as text, never re-serialized, so the operator's comments stay; every
 * edit is checked by parsing the result, and refused when the file's shape is one it does not handle.
 * The routes that call them are model/inventory.ts and gateway/settings.ts.
 */

/**
 * runtimes.yaml with one more runtime for a CLI found here: its absolute path (the service's PATH
 * may not have it), under the CLI's name or the next free `<cli>-2`. The text is edited, not
 * re-serialized, so the operator's comments stay; the result must parse with the new runtime in it.
 * When the workspace has no file, it starts from the runtimes the environment describes. `beside`: runtimes of
 * the kind whose own command is not there; they stay as they are, and the new one is added next to them.
 */
export function addRuntimeText(current: string | undefined, entry: { cli: string; kind: string; path: string; beside?: string[] }, env: Record<string, string | undefined> = process.env): { text: string; name: string } {
  const text = current ?? envRuntimesText(runtimesFromEnv(env));
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^runtimes:\s*(#.*)?$/.test(l));
  if (at < 0) throw new Error(`${RUNTIMES_FILE} has no block-style runtimes: mapping to add to; add the runtime by hand`);
  const { config } = parseRuntimesYaml(text, env);
  // Added earlier and not running yet: the file already has it, a restart is what is missing.
  const pending = config.runtimes.find((r) => r.kind === entry.kind && !entry.beside?.includes(r.name));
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
    block.push(`${i2}# Claude Code through the built-in model gateway: its tiers are the gateway's (Settings → Model gateway, docs/model-gateway.md)`, `${i2}kind: claude-code`, `${i2}bin: [${JSON.stringify(entry.claude)}]`, `${i2}gateway: space`);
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
