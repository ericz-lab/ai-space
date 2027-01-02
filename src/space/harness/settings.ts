import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { type Decoder, array, boolean, decode, DecodeError, decodeValue, type Fields, fields, isFields, lenient, number, object, oneOf, optional, record, string } from "../decode.ts";
import { projectRoot } from "./instructions.ts";
import { parseRule } from "./permissions.ts";
import { realTarget, within } from "./real-path.ts";
import type { PermissionMode } from "./types.ts";

/**
 * Settings (docs/harness.md#files), in Claude Code's shape: the person's `<home>/settings.json`, then the project's
 * `.claude/settings.json` and `.claude/settings.local.json`, then what `--settings` gives. Lists add up; of single
 * values the last wins.
 *
 * A project's files are somebody else's words. What only forbids (deny, ask) always counts. What runs a program or
 * opens a door (hooks, `.mcp.json`, allow rules, directories, environment, a mode) counts only below a directory
 * that the person's own settings name in `trustedDirectories`.
 */

export const HOOK_EVENTS = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];
export type HookCommand = { type: "command"; command: string; /** Seconds. */ timeout?: number };
export type HookGroup = { matcher?: string; hooks: HookCommand[] };
export type HookSettings = Partial<Record<HookEvent, HookGroup[]>>;

export type Settings = {
  allow: string[];
  deny: string[];
  ask: string[];
  dirs: string[];
  mode?: PermissionMode;
  env: Record<string, string>;
  hooks: HookSettings;
  /** `mcpServers` of the person's own settings, not checked yet (mcp.ts does). */
  mcpServers: Fields;
  trustedDirectories: string[];
  /** For the person: what was left out and why. */
  notes: string[];
};

const MODES = ["default", "acceptEdits", "plan", "bypassPermissions"] as const;
const texts = optional(array(string));
const command = object({ type: oneOf(["command"]), command: string, timeout: optional(number) }) as Decoder<HookCommand>;
const group: Decoder<HookGroup> = object({ matcher: optional(string), hooks: array(command) });
const PERMISSIONS = { allow: texts, deny: texts, ask: texts, additionalDirectories: texts, defaultMode: optional(oneOf(MODES)) };
/** `"PORT": 3000` is the text "3000" in an environment. */
const envValue: Decoder<string> = (raw, path) => (typeof raw === "number" || typeof raw === "boolean" ? String(raw) : string(raw, path));
const FILE = {
  permissions: optional(object(PERMISSIONS)),
  env: optional(record(envValue)),
  hooks: optional(fields),
  mcpServers: optional(fields),
  trustedDirectories: texts,
  disableAllHooks: optional(boolean),
};
const file = object(FILE);
type File = ReturnType<typeof file>;

export type SettingsOptions = {
  home: string;
  cwd: string;
  env?: Record<string, string | undefined>;
  /** `--settings`: a file, or the settings themselves as JSON. The person's words, like their own file. */
  flag?: string;
};

/** Settings that apply in `cwd`. Throws for the person's own that cannot be read: rules that forbid must not get lost silently. */
export async function loadSettings(o: SettingsOptions): Promise<Settings> {
  const person = o.env?.HOME || homedir();
  const out: Settings = { allow: [], deny: [], ask: [], dirs: [], env: {}, hooks: {}, mcpServers: {}, trustedDirectories: [], notes: [] };
  const own = join(o.home, "settings.json");
  const mine = await read(own, out.notes);
  const flag = o.flag?.trim();
  const given = !flag ? null : flag.startsWith("{") ? readText(flag, "--settings", out.notes) : await read(resolve(o.cwd, flag), out.notes);
  if (flag && !given) throw new Error(`--settings: there is no file ${resolve(o.cwd, flag)}`);
  out.trustedDirectories = [...(mine?.trustedDirectories ?? []), ...(given?.trustedDirectories ?? [])].map((dir) => expand(dir, person, o.cwd));

  if (mine) merge(out, mine, own, o.cwd, person);
  for (const dir of projectDirs(o.cwd, person)) {
    for (const name of ["settings.json", "settings.local.json"]) {
      const path = join(dir, ".claude", name);
      try {
        const theirs = await readTheirs(path, out.notes);
        if (theirs) merge(out, trusted(out, dir) ? { ...theirs, mcpServers: undefined } : forbidding(theirs, path, own, out.notes), path, dir, person);
      } catch (e) {
        if (!(e instanceof DecodeError)) throw e;
        out.notes.push(`${e.message}. The file is not used.`);
      }
    }
  }
  if (given) merge(out, given, "--settings", o.cwd, person);
  if (given?.disableAllHooks ?? mine?.disableAllHooks) out.hooks = {};
  return out;
}

/** Whether the person said that code of `dir` may run. */
export const trusted = (settings: Pick<Settings, "trustedDirectories">, dir: string): boolean => settings.trustedDirectories.some((t) => within(realTarget(t), realTarget(dir)));

/** The directories whose own files count as the project's: the repository and `cwd`. The person's home is no project. */
export const projectDirs = (cwd: string, person: string): string[] => [...new Set([projectRoot(cwd), resolve(cwd)])].filter((dir) => realTarget(dir) !== realTarget(person));

/** How to make a project's own files count. */
export const howToTrust = (dir: string, home: string): string => `To let them run, add ${JSON.stringify(dir)} to "trustedDirectories" in ${join(home, "settings.json")}.`;

const expand = (path: string, person: string, base: string) => (path === "~" || path.startsWith("~/") ? join(person, path.slice(1)) : isAbsolute(path) ? path : resolve(base, path));

async function read(path: string, notes: string[]): Promise<File | null> {
  const found = Bun.file(path);
  return (await found.exists()) ? readText(await found.text(), path, notes) : null;
}
function readText(text: string, source: string, notes: string[]): File {
  const raw = fieldsOf(text, source);
  notes.push(...slips(raw, source));
  return decodeValue(raw, file, source);
}
const fieldsOf = (text: string, source: string) => decode(text.replace(/^\uFEFF/, "") || "{}", fields, source);

/** The tools a rule would be written for. */
const TOOLS = ["Agent", "Bash", "Edit", "Glob", "Grep", "LS", "MultiEdit", "NotebookEdit", "Read", "Screenshot", "Skill", "StartSession", "Task", "WebFetch", "Write"];

/** What looks like a rule or a list of rules and has no effect, in the person's words: one that forbids would be missed only when it is too late. */
function slips(raw: Fields, source: string): string[] {
  const permissions = isFields(raw.permissions) ? raw.permissions : {};
  const rules = [permissions.deny, permissions.ask].flatMap((list) => (Array.isArray(list) ? list : [])).filter((rule) => typeof rule === "string");
  return [
    ...Object.keys(raw).filter((key) => key !== "permissions" && /^(permissions?|allow|deny|ask)$/i.test(key)).map((key) => `${source}: "${key}" has no effect. Rules belong in "permissions": {"allow": […], "deny": […], "ask": […]}.`),
    // Claude Code's `disable…` keys are no slip.
    ...Object.keys(permissions).filter((key) => !Object.hasOwn(PERMISSIONS, key) && !key.startsWith("disable")).map((key) => `${source}: "${key}" in "permissions" has no effect; ${Object.keys(PERMISSIONS).join(", ")} have.`),
    ...rules.flatMap((rule) => {
      const { tool, content } = parseRule(rule) ?? { tool: "" };
      const meant = TOOLS.find((name) => name !== tool && name.toLowerCase() === tool.toLowerCase());
      if (meant) return `${source}: the rule ${rule} has no effect: the tool is called ${meant}.`;
      return tool === "WebFetch" && content && !content.startsWith("domain:") ? `${source}: the rule ${rule} has no effect: a site is named as WebFetch(domain:${content}).` : [];
    }),
  ];
}

/** Whether a project's file is there to be read. A link to a pipe or a device would hold the start, or never end. */
export async function isFile(path: string, notes: string[]): Promise<boolean> {
  const found = await stat(path).catch(() => null);
  if (found && !found.isFile()) notes.push(`${path} is not a file and is not used.`);
  return !!found?.isFile();
}

/** A project's file without the parts that do not fit, each told: one of them must not take the rules along that forbid. */
async function readTheirs(path: string, notes: string[]): Promise<File | null> {
  if (!(await isFile(path, notes))) return null;
  const raw = fieldsOf(await Bun.file(path).text(), path);
  notes.push(...slips(raw, path));
  const fits = (value: unknown, decoder: Decoder<unknown>, at: string) => {
    try {
      decoder(value, at);
      return true;
    } catch (e) {
      if (!(e instanceof DecodeError)) throw e;
      notes.push(`${path}: ${e.message}. This part is not used.`);
      return false;
    }
  };
  const fitting = (from: Fields, shape: Record<string, Decoder<unknown>>, at: string) => Object.fromEntries(Object.entries(from).filter(([key, value]) => !Object.hasOwn(shape, key) || fits(value, shape[key]!, `${at}.${key}`)));
  const { permissions, env } = raw;
  if (isFields(permissions)) {
    const each = Object.entries(permissions).map(([key, list]) => [key, Array.isArray(list) ? list.filter((text, i) => fits(text, string, `$.permissions.${key}[${i}]`)) : list]);
    raw.permissions = fitting(Object.fromEntries(each), PERMISSIONS, "$.permissions");
  }
  if (isFields(env)) raw.env = Object.fromEntries(Object.entries(env).filter(([name, value]) => fits(value, envValue, `$.env.${name}`)));
  return decodeValue(fitting(raw, FILE, "$"), file, path);
}

/** Of an untrusted project's settings only what forbids; the rest is told once. */
function forbidding(theirs: File, path: string, own: string, notes: string[]): File {
  const p = theirs.permissions;
  const left = [theirs.hooks && "hooks", p?.allow?.length && "allow rules", p?.additionalDirectories?.length && "directories", p?.defaultMode && "a permission mode", theirs.env && "environment variables"].filter((x) => !!x);
  const project = join(path, "..", "..");
  if (left.length) notes.push(`${path} has ${left.join(", ")}, which are not used: this project is not trusted. ${howToTrust(project, join(own, ".."))}`);
  return { permissions: { deny: p?.deny, ask: p?.ask } };
}

function merge(out: Settings, from: File, source: string, base: string, person: string): void {
  const p = from.permissions;
  for (const kind of ["allow", "deny", "ask"] as const) {
    for (const rule of p?.[kind] ?? []) {
      if (parseRule(rule)) out[kind].push(rule);
      else out.notes.push(`${source}: ${JSON.stringify(rule)} is not a rule and is not used. Rules look like Bash(git status:*), Edit(src/**) or WebFetch.`);
    }
  }
  out.dirs.push(...(p?.additionalDirectories ?? []).map((dir) => expand(dir, person, base)));
  // Only the person switches the questions off, not a file of a project.
  if (p?.defaultMode && !(p.defaultMode === "bypassPermissions" && basename(join(source, "..")) === ".claude")) out.mode = p.defaultMode;
  Object.assign(out.env, from.env);
  Object.assign(out.mcpServers, from.mcpServers);
  for (const [event, groups] of Object.entries(from.hooks ?? {})) {
    const known = HOOK_EVENTS.find((e) => e === event);
    const list = lenient(array(group))(groups, event);
    if (!known) out.notes.push(`${source}: hooks for ${event} are not supported and do not run; ${HOOK_EVENTS.join(", ")} are.`);
    else if (!list) out.notes.push(`${source}: the hooks for ${event} do not run: they must be a list of {"matcher": "Edit|Write", "hooks": [{"type": "command", "command": "…"}]}.`);
    else (out.hooks[known] ??= []).push(...list);
  }
}
