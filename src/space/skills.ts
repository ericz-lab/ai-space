import { lstat, mkdir, readdir, readlink, unlink } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { frontMatter } from "./frontmatter.ts";
import { linkDirectory } from "./host-fs.ts";
import { cutText } from "./text.ts";

/**
 * One skill directory for the whole workspace.
 *
 * ai-space's shared skills (`skills/` in the checkout) and every app's skills
 * (`apps/<app>/skills/` per the app spec, plus an app's own `.claude/skills/`)
 * are linked into `<workspace>/.claude/skills/` for Claude Code and
 * `<workspace>/.agents/skills/` for Codex, so a session of either that runs in
 * the workspace sees all of them, the same way a project's own skills would be. Refreshed on boot, on `init` and on every
 * workspace sync (`POST /api/apps/sync`), so a skill an app adds or drops
 * shows up without a restart.
 *
 * Names: a skill keeps its directory name; shared skills win a collision and
 * the app's copy is linked as `<app>-<skill>` instead. Links into `apps/`, the
 * shared skills or an extra app directory that are no longer wanted are removed,
 * as are dangling ones; anything else in the directory (a real directory, a
 * link the user made elsewhere) is left alone and keeps its name.
 */

export const SKILL_FILE = "SKILL.md";
/** Where an app keeps its skills, in order of preference. */
export const APP_SKILL_DIRS = ["skills", join(".claude", "skills")] as const;

export type SkillSource = {
  /** Link name in the workspace skill directory. */
  name: string;
  /** The skill directory the link points to. */
  dir: string;
  /** `space` for a shared skill, else the app's directory name. */
  owner: string;
};

export type SkillLinkResult = {
  /** Where the links live, one directory per runtime that looks for them (`SKILL_LINK_DIRS`). */
  dirs: string[];
  /** Every link each directory now holds, in link order. */
  linked: SkillSource[];
  /** Links removed, from any of the directories, because their source is gone or no longer wanted. */
  removed: string[];
  /** Skills linked under a prefixed name because a shared skill or an earlier app took theirs. */
  renamed: { owner: string; skill: string; name: string }[];
};

/** Where a runtime looks for a project's skills: Claude Code in the first, Codex in the second (docs/app-spec.md#runtime-skill-directories). */
const SKILL_LINK_DIRS = [join(".claude", "skills"), join(".agents", "skills")] as const;

export function skillLinkDirs(home: string): string[] {
  return SKILL_LINK_DIRS.map((sub) => join(home, sub));
}

/** Subdirectories of `dir` that carry a SKILL.md, sorted by name. */
export async function listSkills(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of entries.sort()) {
    if (name.startsWith(".")) continue;
    if (await Bun.file(join(dir, name, SKILL_FILE)).exists()) out.push(join(dir, name));
  }
  return out;
}

/** Every skill directory an app ships, looking in each of `APP_SKILL_DIRS`. */
export async function appSkills(appDir: string): Promise<string[]> {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const sub of APP_SKILL_DIRS) {
    for (const dir of await listSkills(join(appDir, sub))) {
      const name = basename(dir);
      if (seen.has(name)) continue; // `skills/` wins over `.claude/skills/` for the same name
      seen.add(name);
      out.push(dir);
    }
  }
  return out;
}

/** The skills to link, shared first, then each app in the order given; names made unique. */
export async function collectSkills(shared: string | undefined, appDirs: string[]): Promise<{ sources: SkillSource[]; renamed: SkillLinkResult["renamed"] }> {
  const sources: SkillSource[] = [];
  const renamed: SkillLinkResult["renamed"] = [];
  const taken = new Set<string>();
  const add = (owner: string, dir: string) => {
    const skill = basename(dir);
    let name = skill;
    if (taken.has(name)) {
      name = `${owner}-${skill}`;
      if (taken.has(name)) return; // the same app dir listed twice; keep the first
      renamed.push({ owner, skill, name });
    }
    taken.add(name);
    sources.push({ name, dir: resolve(dir), owner });
  };
  if (shared) for (const dir of await listSkills(shared)) add("space", dir);
  for (const appDir of appDirs) {
    const owner = basename(resolve(appDir));
    for (const dir of await appSkills(appDir)) add(owner, dir);
  }
  return { sources, renamed };
}

/**
 * Make each of the workspace's skill directories hold exactly one link per skill in `shared` and
 * the apps. Idempotent; an existing link to the right place is kept as is.
 */
export async function linkSkills(home: string, shared: string | undefined, appDirs: string[]): Promise<SkillLinkResult> {
  const dirs = skillLinkDirs(home);
  const { sources, renamed } = await collectSkills(shared, appDirs);
  // Links into these are ours: the shared skills, the workspace's apps/ and any extra app dir.
  const roots = [shared, join(home, "apps"), ...appDirs].filter((p): p is string => !!p).map((p) => resolve(p) + sep);
  const removed = new Set<string>();
  for (const dir of dirs) for (const name of await linkInto(dir, sources, roots)) removed.add(name);
  return { dirs, linked: sources, removed: [...removed], renamed };
}

/** One directory's links brought in line with `sources`; returns the names removed. `roots`: links into these are ours to manage. */
async function linkInto(dir: string, sources: SkillSource[], roots: string[]): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const wanted = new Map(sources.map((s) => [s.name, s.dir]));
  const removed: string[] = [];
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    let st;
    try {
      st = await lstat(path);
    } catch {
      continue;
    }
    if (!st.isSymbolicLink()) continue;
    const target = resolve(dir, await readlink(path));
    if (wanted.get(name) === target) {
      wanted.delete(name); // already right
      continue;
    }
    // Ours to manage when it points into a skill source, or nowhere at all.
    const dangling = !(await Bun.file(join(target, SKILL_FILE)).exists());
    if (dangling || roots.some((r) => target.startsWith(r))) {
      await unlink(path);
      removed.push(name);
    } else {
      wanted.delete(name); // a link the user made; do not fight over the name
    }
  }
  for (const [name, target] of wanted) {
    try {
      await linkDirectory(target, join(dir, name));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; // a real directory of that name: the user's, keep it
    }
  }
  return removed;
}

/** One line for the boot log. */
export function describeSkillLinks(r: SkillLinkResult): string {
  const shared = r.linked.filter((s) => s.owner === "space").length;
  const apps = new Set(r.linked.filter((s) => s.owner !== "space").map((s) => s.owner)).size;
  const parts = [`${r.linked.length} skill${r.linked.length === 1 ? "" : "s"} linked (${shared} shared, ${r.linked.length - shared} from ${apps} app${apps === 1 ? "" : "s"}) in ${r.dirs.join(" and ")}`];
  if (r.removed.length) parts.push(`removed ${r.removed.join(", ")}`);
  for (const x of r.renamed) parts.push(`${x.owner}/${x.skill} linked as ${x.name} (name taken)`);
  return parts.join("; ");
}

// ---- skills of one agent (docs/app-spec.md#skills)

export type AgentSkill = { name: string; description: string; file: string; owner: string };

/** A description stands in the system prompt of every turn. */
const MAX_DESCRIPTION = 1536;

/** `name` and `description` from a SKILL.md's frontmatter; the directory name when absent. */
export function skillMeta(text: string, fallback: string): { name: string; description: string } {
  const field = frontMatter(text);
  return { name: field("name") || fallback, description: cutText(field("description"), MAX_DESCRIPTION) };
}

export type AgentSkillContext = {
  /** The agent's app and its directory: `./…` references resolve inside it. */
  app: string;
  appDir: string;
  /** ai-space's shared skills (`space:<skill>`). */
  shared?: string;
  /** Another app's directory (`<app>:<skill>`), undefined when the space has no such app. */
  appDirOf: (app: string) => string | undefined;
};

/**
 * An agent's `skills:` list resolved to SKILL.md files: `./skills` (every skill under it), `./skills/x`
 * (one), `space:x` (shared), `<app>:x` (another app's skill, from its `skills/` or `.claude/skills/`).
 * A reference that resolves to nothing is reported in `missing`, never an error: a skill an app
 * drops must not stop its agents.
 */
export async function resolveAgentSkills(refs: string[], ctx: AgentSkillContext): Promise<{ skills: AgentSkill[]; missing: string[] }> {
  const skills: AgentSkill[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  const add = async (dir: string, owner: string) => {
    const file = join(dir, SKILL_FILE);
    if (seen.has(file)) return;
    const f = Bun.file(file);
    if (!(await f.exists())) return;
    seen.add(file);
    const meta = skillMeta(await f.text(), basename(dir));
    skills.push({ ...meta, file, owner });
  };
  const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
  for (const ref of refs) {
    const before = skills.length;
    const colon = ref.indexOf(":");
    if (ref.startsWith(".") || ref.startsWith("/") || colon < 0) {
      const root = resolve(ctx.appDir);
      const dir = resolve(root, ref);
      if (dir !== root && !dir.startsWith(root + sep)) { missing.push(ref); continue; }
      if (await Bun.file(join(dir, SKILL_FILE)).exists()) await add(dir, ctx.app);
      else for (const d of await listSkills(dir)) await add(d, ctx.app);
    } else {
      const owner = ref.slice(0, colon), name = ref.slice(colon + 1);
      if (!SKILL_NAME.test(name)) { missing.push(ref); continue; }
      if (owner === "space") { if (ctx.shared) await add(join(ctx.shared, name), "space"); }
      else {
        const dir = ctx.appDirOf(owner);
        const found = dir ? (await appSkills(dir)).find((d) => basename(d) === name) : undefined;
        if (found) await add(found, owner);
      }
    }
    if (skills.length === before) missing.push(ref);
  }
  return { skills, missing };
}

/** The part of an agent's system prompt that lists its skills; empty when it has none. */
export function agentSkillsPrompt(r: { skills: AgentSkill[]; missing: string[] }): string {
  if (!r.skills.length && !r.missing.length) return "";
  const lines = [
    "--- Skills ---",
    "These skills are yours. Each is a SKILL.md holding a workflow. When a request matches a skill's description, read its file first and follow it; read only the ones you need. A skill gives a workflow, not extra authorization.",
    ...r.skills.map((s) => `- ${s.name}${s.owner ? ` (${s.owner})` : ""}: ${s.description || "(no description)"}\n  File: ${s.file}`),
  ];
  if (r.missing.length) lines.push(`Not available on this space: ${r.missing.join(", ")}. Say so if a request needs them.`);
  return lines.join("\n");
}
