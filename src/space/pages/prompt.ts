/**
 * What W-Pages says to an agent, and how it reads the agent's run back. The run's events are the
 * runtime's stream-json, which every ai-space runtime adapter emits (Claude Code's shape), followed
 * by the Space's own `{"type":"error"}` and `{"type":"done"}`.
 */
import { join } from "node:path";
import type { Kind } from "./kinds/types.ts";
import type { Chip } from "./store.ts";

/** The command an agent publishes with (the publish-page skill). */
export const PUBLISH_COMMAND = "space pages publish";

/**
 * Told to the agents the person talks to, Space Assistant and the Director (docs/pages.md#when-an-agent-publishes):
 * finished work goes to W-Pages without being asked for. It names the skill's file, so it holds on every
 * runtime, also one that does not list the workspace's skills.
 */
export function publishRule(sharedSkills?: string): string {
  const skill = sharedSkills ? join(sharedSkills, "publish-page", "SKILL.md") : "the publish-page skill";
  return `Finished work the person will look at or keep (a document, a report, a plan or proposal, a page or UI design, slides, a table, a dashboard, a whiteboard) goes to W-Pages, also when they do not ask for a page: read ${skill} and the file of the kind it names, make the work in data/pages/work/<name>/, run \`${PUBLISH_COMMAND}\` and answer with the address it prints. Use it instead of a loose file or a page on another service. Not for an answer that fits in the conversation, nor when the person names a file format (Word, PDF, Excel, Markdown) or another place for it.`;
}

/**
 * `kind`: the page's kind (kinds/); its note and part noun shape the message.
 * `picked`: the version the thread's element (the first selection) was picked on, when it is not this one.
 */
export type PageFacts = { name: string; version: number; url: string; picked?: number; kind?: Pick<Kind, "rootFiles" | "agentNote" | "partNoun"> };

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

function request(text: string, chips: Chip[], { kind, picked }: PageFacts): string {
  const parts: string[] = [];
  // What this kind of page is, said once in every message about one.
  if (kind?.agentNote) parts.push(kind.agentNote, "");
  if (chips.length) parts.push("What they selected in the page:", describeChips(chips, kind?.partNoun));
  // A selector counts positions: on another version it may name the element's neighbour.
  if (picked !== undefined && chips[0]?.selector) parts.push(`   (1 was picked on version ${picked}: the selector may point at another element by now, so go by its words.)`);
  if (chips.length) parts.push("");
  parts.push("Their message:", text.trim() || "(no text: look at what they selected)");
  return parts.join("\n");
}

/** Into the conversation that published the page: it knows the source; it is asked to change and republish it. */
export function continueMessage(page: PageFacts, text: string, chips: Chip[], opts: { source?: string; publish: string; workDir?: string }): string {
  return [
    `[W-Pages] The user is looking at the web page "${page.name}" (version ${page.version}, ${page.url}), which was published from this conversation${opts.source ? ` (from ${opts.source})` : ""}, and asks for a change.`,
    "",
    request(text, chips, page),
    "",
    opts.workDir
      ? `Someone has changed this page by hand in W-Pages since it was published, so its source here is out of date. Its current files are in ${opts.workDir}: bring those changes into the source first (or work from that folder), and keep them.\n`
      : null,
    `Edit the page's source and publish it again under the same name with the publish-page skill, for example \`${opts.publish} <source> --name ${page.name}\`. The user's viewer reloads when the new version appears. Then answer in one or two sentences, in the user's language, saying what you changed.`,
  ].filter((l) => l !== null).join("\n");
}

/** To W-Pages' own editor, with the page's files exported into a work directory. */
export function editorMessage(page: PageFacts, text: string, chips: Chip[], opts: { workDir: string; publish: string; first: boolean }): string {
  return [
    `[W-Pages] The web page "${page.name}" (version ${page.version}, ${page.url}) needs a change.`,
    opts.first
      ? `Its current files are in ${opts.workDir} (${page.kind?.rootFiles ?? "index.html"} at the root).`
      : `Its current files (version ${page.version}) have been exported again into a new folder, ${opts.workDir}; work from them, not from memory. The folder of an earlier message is out of date, but changes you left unpublished there are still in it.`,
    "",
    request(text, chips, page),
    "",
    `Edit the files in ${opts.workDir}, then publish them with \`${opts.publish} ${opts.workDir} --name ${page.name}\`. The user's viewer reloads when the new version appears. Then answer in one or two sentences, in the user's language, saying what you changed.`,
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
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return {};
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const ev = raw as Record<string, unknown>;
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

/**
 * The built-in editor's prompt (`space/page-editor`, the wpages app's `editor` agent): a page's new
 * conversation when the one that published it cannot be continued. The publish-page skill follows it.
 */
export function pageEditorSystemPrompt(workDir: string): string {
  return `You change web pages published in W-Pages, the page publisher built into this ai-space.

Each message names one page (its name, version and address), says what the user selected in it
(CSS selectors with a cut of the element's HTML, or the words they selected), and what they want.
The page's current files are already exported into a work directory the message names (under
${workDir}), with the kind's root file there (index.html, or deck.json, doc.json, sheet.json, ...).

1. Read the files you need, then edit them in that directory. Change what was asked and nothing
   else; keep the page's own style, language and structure.
2. Publish the directory again under the same name with the publish-page skill:
   \`${PUBLISH_COMMAND} <work directory> --name <page name>\`. Never pick a new name, never
   delete a page. \`space pages versions <name>\` lists what was published before.
3. Answer in one or two sentences, in the user's language, saying what you changed. If the request
   is unclear or cannot be done in a static page, say so and publish nothing.

A page may be another kind than an ordinary one (a design, slides, a document, a spreadsheet, a
dashboard, a whiteboard, a design system or a film: its JSON file at the root).
The message then starts with what that kind is and what to edit, and a comment names the part it is
on (a board: its id and file). Follow that note and the publish-page skill's \`kinds/<kind>.md\`;
keep part ids as they are (comments are pinned to them).

The user watches the page in W-Pages; it reloads by itself when the new version appears. Later
messages in this conversation are about the same page; its files are exported again for each, into
a new folder, so read them there instead of relying on what you remember.`;
}


/** The editor's tools under Claude Code (the app's manifest list, with the Space's command in place of the app's CLI). */
export const PAGE_EDITOR_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep", "Bash(space pages *)", "Bash(ls *)", "Bash(mkdir *)", "Bash(cp *)", "Bash(mv *)", "Bash(cat *)"] as const;
