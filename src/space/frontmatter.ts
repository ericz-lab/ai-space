import { fieldsOrNull } from "./decode.ts";

/**
 * The fields of a Markdown file's front matter (a SKILL.md, a memory), each as one line of text: "" for one that is
 * not there. Read as YAML, so that a folded, block or continued value comes whole. People and agents also write what is
 * no YAML (`description: Use when: …`): then, and for a value that is no text, the field is the rest of its line.
 */
export function frontMatter(text: string): (key: string) => string {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  let yaml: ReturnType<typeof fieldsOrNull> = null;
  try {
    yaml = fieldsOrNull(Bun.YAML.parse(block));
  } catch {
    /* read by line */
  }
  return (key) => {
    const line = (new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(block)?.[1] ?? "").trim().replace(/^(["'])([\s\S]*)\1$/, "$2");
    const value = yaml?.[key];
    if (typeof value !== "string") return line;
    const whole = value.replace(/\s+/g, " ").trim();
    // ` #` begins a comment in YAML; in a sentence it is meant as written.
    return line.startsWith(whole) ? line : whole;
  };
}
