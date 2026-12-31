import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { frontMatter } from "../frontmatter.ts";
import { SKILL_FILE, skillMeta } from "../skills.ts";
import { clip, cutText } from "../text.ts";
import { foldersDown, projectRoot } from "./instructions.ts";
import { defineTool, failed } from "./tools/define.ts";
import type { Tool } from "./types.ts";

/**
 * Skills (docs/harness.md#files): a folder with a SKILL.md that says how to do one kind of work. The prompt carries
 * names and descriptions; the text itself comes when the model calls `Skill` or the person types `/name`.
 */

export type Skill = {
  name: string;
  description: string;
  /** Its SKILL.md. */
  file: string;
  dir: string;
  /** Offered to the model; a skill with `disable-model-invocation: true` waits for the person. */
  model: boolean;
  /** Offered to the person as `/name`; not with `user-invocable: false`. */
  person: boolean;
  argumentHint?: string;
};

const PROJECT_DIRS = [join(".claude", "skills"), join(".agents", "skills")];
/** The most text of a SKILL.md the model gets at once. */
const MAX_BODY_CHARS = 60_000;

/** The SKILL.md files of a skills folder: `<name>/SKILL.md`, or one level deeper in a group; `dir` may be a skill itself. */
async function skillFiles(dir: string, depth = 0): Promise<string[]> {
  const own = join(dir, SKILL_FILE);
  // Skill folders are often links. A link in a clone that makes another file (a key) pass for a skill is not one.
  if ((await stat(own).catch(() => null))?.isFile()) return basename(await realpath(own)) === SKILL_FILE ? [own] : [];
  if (depth > 2) return [];
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => !n.startsWith(".") && n !== "node_modules").sort();
  const found = await Promise.all(names.map((n) => skillFiles(join(dir, n), depth + 1)));
  return found.flat();
}

/**
 * Every skill by name, sorted. Of two with one name the later place counts: the harness home, the project's root and
 * the folders down to the working directory, then `dirs`, which the caller named.
 */
export async function loadSkills(opts: { cwd: string; /** The harness home. */ home: string; dirs?: string[] }): Promise<Skill[]> {
  const places = [join(opts.home, "skills"), ...foldersDown(projectRoot(opts.cwd), opts.cwd).flatMap((d) => PROJECT_DIRS.map((s) => join(d, s))), ...(opts.dirs ?? [])];
  const byName = new Map<string, Skill>();
  for (const file of (await Promise.all(places.map((p) => skillFiles(p)))).flat()) {
    const text = await Bun.file(file).text().catch(() => "");
    if (!text.trim()) continue;
    const dir = dirname(file);
    const meta = skillMeta(text, basename(dir));
    const field = frontMatter(text);
    const name = /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,63}$/u.test(meta.name) ? meta.name : basename(dir).replace(/\s+/g, "-");
    const hint = field("argument-hint");
    byName.set(name, {
      name,
      description: meta.description || clip(firstWords(body(text)), 300),
      file,
      dir,
      model: field("disable-model-invocation").toLowerCase() !== "true",
      person: field("user-invocable").toLowerCase() !== "false",
      ...(hint ? { argumentHint: hint } : {}),
    });
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

const body = (text: string) => text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[^\n]*(\r?\n|$)/, "").trim();
const firstWords = (text: string) => text.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !p.startsWith("#"))?.replace(/\s+/g, " ") ?? "";

/** About how many tokens a text is: four Latin letters are one, a Chinese character is most of one. */
const tokens = (text: string) => {
  const wide = text.match(/[^\x00-\u024f]/g)?.length ?? 0;
  return (text.length - wide) / 4 + wide * 0.8;
};

/** The section of the system prompt; "" when no skill is the model's. Too long a list loses the ends of its descriptions first, then all of them. */
export function skillsText(skills: Skill[], budget = 4_000): string {
  const own = skills.filter((s) => s.model);
  if (!own.length) return "";
  const head = [
    "# Skills",
    "A skill is a tested way to do one kind of work here. When a request fits a skill's description, or the person names one, call Skill with its name BEFORE you start, then follow what it says. Do not guess what a skill says from its description, and call only names on this list.",
  ].join("\n");
  for (const max of [1_000, 400, 200, 100, 0]) {
    const lines = own.map((s) => `- ${s.name}${max && s.description ? `: ${clip(s.description, max)}` : ""}`);
    if (tokens(lines.join("\n")) <= budget) return `${head}\n\n${lines.join("\n")}`;
  }
  const lines: string[] = [];
  let used = 0;
  for (const s of own) {
    used += tokens(`- ${s.name}\n`);
    if (used > budget) break;
    lines.push(`- ${s.name}`);
  }
  return `${head}\n\n${lines.join("\n")}\n(${own.length - lines.length} more are not shown: call Skill with skill "list" to see every name.)`;
}

/** A skill's whole text as the model gets it, its arguments put in. */
async function skillBody(skill: Skill, args: string): Promise<string> {
  const text = body(await Bun.file(skill.file).text());
  const words = args.match(/"[^"]*"|'[^']*'|\S+/g)?.map((w) => w.replace(/^(["'])(.*)\1$/, "$2")) ?? [];
  const placed = /\$ARGUMENTS/.test(text);
  const filled = text
    .replaceAll("${CLAUDE_SKILL_DIR}", () => skill.dir)
    .replace(/\$ARGUMENTS\[(\d+)\]/g, (_, n) => words[Number(n)] ?? "")
    .replace(/\$ARGUMENTS\b/g, () => args);
  const shown = cutText(filled, MAX_BODY_CHARS);
  return [
    `Base directory of this skill: ${skill.dir} (a relative path in the skill starts there, not in the working directory)`,
    ...(args && !placed ? [`Arguments: ${args}`] : []),
    "",
    shown,
    ...(shown.length < filled.length ? ["", `[Cut here: read ${skill.file} for the rest.]`] : []),
  ].join("\n");
}

/** The skill whose text this is, as `skillTool` answers it and `expandSkill` says it; undefined for other words. */
export function loadedSkill(text: string): { name: string; dir: string } | undefined {
  const [, name, dir] = /^(?:<system-reminder>\n)?(?:The|I start the) skill "([^"]+)" .*\n\nBase directory of this skill: (.+) \(a relative path/.exec(text) ?? [];
  return name && dir ? { name, dir } : undefined;
}

const find = (skills: Skill[], name: string) => {
  const want = name.toLowerCase();
  return skills.find((s) => s.name === name) ?? skills.find((s) => s.name.toLowerCase() === want) ?? skills.find((s) => basename(s.dir).toLowerCase() === want);
};

/** `/name arguments` typed by the person, as the message the model gets; null when that is no skill of theirs. */
export async function expandSkill(skills: Skill[], text: string): Promise<{ skill: Skill; text: string } | null> {
  const [, name, args = ""] = /^\s*\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text) ?? [];
  const skill = name ? find(skills.filter((s) => s.person), name) : undefined;
  if (!skill) return null;
  return { skill, text: `I start the skill "${skill.name}" with /${skill.name}. It is loaded here, so do not call Skill for it. Follow it now.\n\n${await skillBody(skill, args.trim())}` };
}

/** `skills` is asked at every call, so one written during the conversation can be used at once. */
export function skillTool(skills: () => Skill[] | Promise<Skill[]>): Tool {
  return defineTool({
    name: "Skill",
    description: [
      "Load a skill: written instructions for one kind of work, listed under Skills in the system prompt.",
      "Call it before you start work that fits a skill's description, and when the person names a skill. The answer is the skill's whole text and its base directory; follow it in your next steps.",
      "Do not load a skill again while its text is still in the conversation, and do not call names that are not on the list.",
    ].join("\n"),
    params: {
      skill: { type: "string", about: "The skill's name, exactly as listed, without a slash", required: true, also: ["name", "command", "skill_name"] },
      args: { type: "string", about: "What the skill should work on, when it takes arguments", also: ["arguments"] },
    },
    access: () => ({ kind: "none" }),
    async run(input) {
      const all = await skills();
      const own = all.filter((s) => s.model);
      const said = input.skill.trim().replace(/^\//, "");
      // The name of a folder may have a space; else what follows one is what the skill should work on.
      const whole = find(all, said);
      const [name = "", ...rest] = whole ? [said] : said.split(/\s+/);
      const args = [...rest, input.args?.trim()].filter(Boolean).join(" ");
      const skill = whole ?? find(all, name);
      if (!skill && name === "list") return { content: own.map((s) => `- ${s.name}: ${clip(s.description, 200)}`).join("\n") || "There are no skills here." };
      if (!skill) return failed(own.length ? `There is no skill "${name}". The skills are: ${own.map((s) => s.name).join(", ")}. If none fits, do the work without one.` : `There is no skill "${name}", and none are installed here. Do the work without one.`);
      if (!skill.model) return failed(`Only the person can start the skill "${skill.name}", by typing /${skill.name}. Tell them so if it is what they need.`);
      return { content: `The skill "${skill.name}" is loaded. Follow it now.\n\n${await skillBody(skill, args)}`, detail: { skill: skill.name, dir: skill.dir } };
    },
  });
}
