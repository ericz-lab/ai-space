import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { skillMeta } from "../skills.ts";
import { inside } from "./paths.ts";

/**
 * The project's own skills for the composer's `/` list (docs/develop.md#composer): every
 * `.claude/skills/<dir>/SKILL.md` under a session's directory, its name and description from the
 * frontmatter. Read safely: each file is resolved through `inside()` (a skill linked from outside
 * the project is left out), only its first bytes are read, and the words are cut to one line.
 */

export const SKILL_LIMITS = { skills: 200, bytes: 8_192, description: 300 } as const;

export type ProjectSkill = { name: string; description: string; file: string };

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** One line, without control characters, at most `max` characters. */
export function oneLine(s: string, max: number): string {
  const line = s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export async function projectSkills(cwd: string, roots: string[] = [cwd]): Promise<ProjectSkill[]> {
  const dir = join(cwd, ".claude", "skills");
  const names = (await readdir(dir).catch(() => [] as string[])).sort();
  const out: ProjectSkill[] = [];
  for (const name of names) {
    if (out.length >= SKILL_LIMITS.skills) break;
    if (name.startsWith(".")) continue;
    const real = await inside(roots, join(dir, name, "SKILL.md"));
    if (!real) continue;
    const text = await Bun.file(real).slice(0, SKILL_LIMITS.bytes).text().catch(() => null);
    if (text === null) continue;
    const meta = skillMeta(text, name);
    out.push({ name: NAME_RE.test(meta.name) ? meta.name : NAME_RE.test(name) ? name : oneLine(name, 64), description: oneLine(meta.description, SKILL_LIMITS.description), file: `.claude/skills/${name}/SKILL.md` });
  }
  return out;
}
