import { join } from "node:path";
import type { RuntimeKind } from "./types.ts";

/**
 * Whether an agent CLI on this machine is set up to answer without its own sign-in: through another
 * address, a key, a helper that hands one out, or a cloud account (docs/model-machines.md#inventory).
 * `claude auth status` and `codex login status` say "not logged in" of such a CLI, and it works all the
 * same. Only whether such a setting is there is asked: no value of one is returned, kept or logged. What
 * cannot be read counts as one, since then it cannot be ruled out.
 */

/** Claude Code's variables that stand in for its sign-in, in the environment and in a settings file's `env`. */
const CLAUDE_VARS = "ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL|UNIX_SOCKET|CUSTOM_HEADERS|IDENTITY_TOKEN\\w*|FOUNDRY_\\w+|BEDROCK_\\w+|VERTEX_\\w+|AWS_\\w+)|CLAUDE_CODE_(?:USE_\\w+|OAUTH_TOKEN\\w*|API_KEY\\w*)|AWS_BEARER_TOKEN_BEDROCK";
const CLAUDE_KEYS = "apiKeyHelper|awsAuthRefresh|awsCredentialExport|gcpAuthRefresh";
/** Codex's. `OPENAI_API_KEY` is none: Codex does not read it on its own. */
const CODEX_VARS = "CODEX_API_KEY|CODEX_ACCESS_TOKEN|OPENAI_BASE_URL";
const CODEX_KEYS = "model_provider|openai_base_url|oss_provider";

const VARS: Partial<Record<RuntimeKind, RegExp>> = { "claude-code": new RegExp(`^(?:${CLAUDE_VARS})$`), "codex-cli": new RegExp(`^(?:${CODEX_VARS})$`) };

/** Set to something: `0` and `false` switch a variable off. */
const isSet = (v: unknown): boolean => (typeof v === "string" ? !["", "0", "false"].includes(v.trim().toLowerCase()) : v !== undefined && v !== null && v !== false && v !== 0);
const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const setIn = (vars: RegExp, table: unknown): boolean => isTable(table) && Object.entries(table).some(([k, v]) => vars.test(k) && isSet(v));

/** A file's text; undefined when there is none, null when it is there and cannot be read. */
async function textOf(path: string): Promise<string | null | undefined> {
  try {
    return await Bun.file(path).text();
  } catch (e) {
    return ["ENOENT", "ENOTDIR"].includes((e as { code?: string }).code ?? "") ? undefined : null;
  }
}

async function anySays(paths: string[], says: (text: string) => boolean): Promise<boolean> {
  for (const path of paths) {
    const text = await textOf(path);
    if (text === undefined || text?.trim() === "") continue;
    try {
      if (text === null || says(text)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

const claudeSettings = (vars: RegExp) => (text: string): boolean => {
  const s: unknown = JSON.parse(text);
  return isTable(s) && (setIn(vars, s.env) || CLAUDE_KEYS.split("|").some((k) => isSet(s[k])));
};

const codexConfig = (text: string): boolean => {
  const c = Bun.TOML.parse(text) as Record<string, unknown>;
  const tables = [c, ...(isTable(c.profiles) ? Object.values(c.profiles) : [])].filter(isTable);
  return (isTable(c.model_providers) && Object.keys(c.model_providers).length > 0) || tables.some((t) => CODEX_KEYS.split("|").some((k) => isSet(t[k]) && !(k === "model_provider" && t[k] === "openai")));
};

/** A shell script in the CLI's place may set any of it before it starts the CLI. */
async function wrapped(bin: string[], vars: RegExp): Promise<boolean> {
  if (bin.length > 1) return true;
  const file = Bun.file(bin[0]!);
  try {
    if (file.size > 65_536 || !/^#!.*\b(?:sh|bash|zsh|dash|fish)\b/.test(await file.slice(0, 100).text())) return false;
    return new RegExp(`${vars.source.slice(1, -1)}|CLAUDE_CONFIG_DIR|CODEX_HOME|--settings|^\\s*(?:source|\\.)\\s`, "m").test(await file.text());
  } catch {
    return false;
  }
}

/** For the CLI `bin` starts on this machine, with the environment ai-space gives it. */
export async function hasOwnAccess(kind: RuntimeKind, bin: string[], env: Record<string, string | undefined>, home: string): Promise<boolean> {
  const vars = VARS[kind];
  if (!vars) return false;
  if (setIn(vars, env) || (await wrapped(bin, vars))) return true;
  if (kind === "claude-code") {
    const dir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
    return anySays([join(dir, "settings.json"), "/Library/Application Support/ClaudeCode/managed-settings.json", "/etc/claude-code/managed-settings.json", "C:\\Program Files\\ClaudeCode\\managed-settings.json"], claudeSettings(vars));
  }
  return anySays([join(env.CODEX_HOME?.trim() || join(home, ".codex"), "config.toml"), "/etc/codex/config.toml", "/etc/codex/managed_config.toml"], codexConfig);
}

/** The same question for a login shell on another machine: a command that succeeds when there is such a setting. It prints nothing. */
export function ownAccessScript(kind: RuntimeKind): string | undefined {
  const set = (vars: string) => `env | grep -qE '^(${vars.replaceAll("\\w", "[A-Za-z0-9_]").replaceAll("(?:", "(")})=.'`;
  if (kind === "claude-code") return `{ ${set(CLAUDE_VARS)} || grep -qsE '"(${CLAUDE_VARS.replaceAll("\\w", "[A-Za-z0-9_]").replaceAll("(?:", "(")}|${CLAUDE_KEYS})"' "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" /etc/claude-code/managed-settings.json; }`;
  if (kind === "codex-cli") return `{ ${set(CODEX_VARS)} || grep -hsE '^[[:space:]]*(${CODEX_KEYS})[[:space:]]*=|^[[:space:]]*\\[model_providers' "\${CODEX_HOME:-$HOME/.codex}/config.toml" /etc/codex/config.toml | grep -qvE '^[[:space:]]*model_provider[[:space:]]*=[[:space:]]*"openai"'; }`;
  return undefined;
}
