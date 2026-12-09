/**
 * What W-Pages says to an agent, and how it reads the agent's run back. The run's events are the
 * runtime's stream-json, which every ai-space runtime adapter emits (Claude Code's shape), followed
 * by the Space's own `{"type":"error"}` and `{"type":"done"}`.
 */
import type { Kind } from "./kinds/types.ts";
import type { Chip } from "./store.ts";

/** `kind`: the page's kind (src/kinds); its note and part noun shape the message. */
export type PageFacts = { name: string; version: number; url: string; kind?: Pick<Kind, "rootFiles" | "agentNote" | "partNoun"> };

const cut = (s: string | undefined, n: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** The selections, one numbered block each: where, the selector, the words or a cut of the element's HTML. */
export function describeChips(chips: Chip[], partNoun = "part"): string {
  return chips
    .map((c, i) => {
      const file = (c.path ?? "/").replace(/^\//, "");
      if (c.kind === "part") return `${i + 1}. The whole ${partNoun} "${c.partTitle ?? c.part}" (id \`${c.part}\`, file ${file}).`;
      const where = c.part
        ? ` on the ${partNoun} "${c.partTitle ?? c.part}" (id \`${c.part}\`, file ${file})`
        : c.path && c.path !== "/" ? ` on ${c.path}` : "";
      if (c.kind === "item") {
        return [`${i + 1}. ${c.label ?? c.key}${where} (key \`${c.key}\`)${c.detail ? ":" : "."}`, c.detail ? `   ${cut(c.detail, 1500)}` : ""].filter(Boolean).join("\n");
      }
      if (c.kind === "text") {
        return [`${i + 1}. Selected text${where}, inside \`${c.selector}\`:`, `   "${cut(c.quote, 600)}"`, c.html ? `   element: ${cut(c.html, 800)}` : ""].filter(Boolean).join("\n");
      }
      return [`${i + 1}. Element \`${c.selector}\`${where}:`, `   ${cut(c.html, 1500) || `<${c.tag ?? "element"}>`}`].join("\n");
    })
    .join("\n");
}

function request(text: string, chips: Chip[], kind?: PageFacts["kind"]): string {
  const parts: string[] = [];
  // What this kind of page is, said once in every message about one.
  if (kind?.agentNote) parts.push(kind.agentNote, "");
  if (chips.length) parts.push("What they selected in the page:", describeChips(chips, kind?.partNoun), "");
  parts.push("Their message:", text.trim() || "(no text: look at what they selected)");
  return parts.join("\n");
}

/** Into the conversation that published the page: it knows the source; it is asked to change and republish it. */
export function continueMessage(page: PageFacts, text: string, chips: Chip[], opts: { source?: string; cli: string }): string {
  return [
    `[W-Pages] The user is looking at the web page "${page.name}" (version ${page.version}, ${page.url}), which was published from this conversation${opts.source ? ` (from ${opts.source})` : ""}, and asks for a change.`,
    "",
    request(text, chips, page.kind),
    "",
    `Edit the page's source and publish it again under the same name with the publish-page skill, for example \`bun ${opts.cli} publish <source> --name ${page.name}\`. The user's viewer reloads when the new version appears. Then answer in one or two sentences, in the user's language, saying what you changed.`,
  ].join("\n");
}

/** To W-Pages' own editor, with the page's files exported into a work directory. */
export function editorMessage(page: PageFacts, text: string, chips: Chip[], opts: { workDir: string; cli: string; first: boolean }): string {
  return [
    `[W-Pages] The web page "${page.name}" (version ${page.version}, ${page.url}) needs a change.`,
    opts.first
      ? `Its current files are in ${opts.workDir} (${page.kind?.rootFiles ?? "index.html"} at the root).`
      : `Its current files (version ${page.version}) have been exported again into ${opts.workDir}; work from them, not from memory.`,
    "",
    request(text, chips, page.kind),
    "",
    `Edit the files in ${opts.workDir}, then publish them with \`bun ${opts.cli} publish ${opts.workDir} --name ${page.name}\`. The user's viewer reloads when the new version appears. Then answer in one or two sentences, in the user's language, saying what you changed.`,
  ].join("\n");
}

/** One line for a tool call: the tool and the part of its input a person recognises. */
export function toolLine(name: string, input: unknown): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const pick = i.file_path ?? i.path ?? i.command ?? i.pattern ?? i.query ?? i.url ?? i.description;
  const hint = typeof pick === "string" ? pick : Array.isArray(pick) ? pick.join(" ") : "";
  const flat = hint.replace(/\s+/g, " ").trim();
  return flat ? `${name} ${flat.length > 160 ? `${flat.slice(0, 159)}…` : flat}` : name;
}

export type Parsed = { session?: string; text?: string; step?: string; stepId?: string; result?: string; error?: string; status?: string; done?: boolean };

/** One `data:` line of a run. */
export function parseEvent(line: string): Parsed {
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return {};
  }
  if (!ev || typeof ev !== "object") return {};
  const out: Parsed = {};
  if (ev.type === "system" && ev.subtype === "init") {
    if (typeof ev.session_id === "string") out.session = ev.session_id;
  } else if (ev.type === "assistant") {
    const content = (ev.message as { content?: unknown } | undefined)?.content;
    if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const c of content as Record<string, unknown>[]) {
        if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) texts.push(c.text.trim());
        else if (c?.type === "tool_use" && typeof c.name === "string") {
          out.step = toolLine(c.name, c.input);
          if (typeof c.id === "string") out.stepId = c.id;
        }
      }
      if (texts.length) out.text = texts.join("\n\n");
    }
  } else if (ev.type === "result") {
    if (typeof ev.session_id === "string") out.session = ev.session_id;
    if (ev.is_error) out.error = typeof ev.result === "string" && ev.result ? ev.result : "the runtime reported an error";
    else if (typeof ev.result === "string" && ev.result.trim()) out.result = ev.result.trim();
  } else if (ev.type === "error") {
    out.error = typeof ev.error === "string" ? ev.error : "the run failed";
    if (typeof ev.status === "string") out.status = ev.status;
  } else if (ev.type === "done") out.done = true;
  return out;
}
