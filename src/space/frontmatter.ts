import { fieldsOrNull } from "./decode.ts";

/**
 * The fields of a Markdown file's front matter (a SKILL.md, a memory), each as one line of text: "" for one that is
 * not there. Read as YAML, so that a folded, block or continued value comes whole. People and agents also write what is
 * no YAML (`description: Use when: …`): then, and for a value that is no text, the field is the rest of its line, or the
 * indented lines below a lone `>` or `|`.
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
    const at = new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(block);
    const line = (at?.[1] ?? "").trim().replace(/^(["'])([\s\S]*)\1$/, "$2");
    const value = yaml?.[key];
    if (typeof value === "string") {
      const whole = value.replace(/\s+/g, " ").trim();
      // ` #` begins a comment in YAML; in a sentence it is meant as written.
      return line.startsWith(whole) ? line : whole;
    }
    if (at && /^[>|][-+\d]{0,2}(\s+#.*)?$/.test(line)) {
      const below = block.slice(at.index + at[0].length).split(/\r?\n/).slice(1);
      const end = below.findIndex((l) => /^\S/.test(l));
      return below.slice(0, end < 0 ? below.length : end).join(" ").replace(/\s+/g, " ").trim();
    }
    // A yes or no with a comment behind it is still one.
    return line.replace(/^(true|false)\s+#.*$/i, "$1");
  };
}
