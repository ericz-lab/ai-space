import { realpathSync } from "node:fs";
import { Markdown, truncateToWidth } from "@earendil-works/pi-tui";
import { splitChoices } from "../../../space/agents/choices.ts";
import { type ChatStep, toolSummary, toolVariant } from "../../../space/agents/steps.ts";
import type { Place } from "../types.ts";
import type { Strings } from "./strings.ts";
import { accent, bad, clean, dim, good, hang, markdownTheme, oneLine, warn } from "./theme.ts";

/**
 * A turn's steps as lines: an answer's Markdown, a tool call as one row with a little of its output, a
 * run of reads as one count, and what happened between the person and the agent. The words are the
 * agent's and its tools': all of them go through `clean`.
 */

/** Lines of output drawn under a call; the rest is behind Ctrl+O. */
const OUTPUT_LINES = 4;

export type StepContext = { t: Strings; lang: "en" | "zh"; /** The conversation's directory by its names (`dirsOf`), left out of the paths under it. */ dirs: string[] };

/** A state's mark; its colour only repeats what the mark and the word beside it say. */
const mark = (state: ChatStep["state"]): string => {
  if (state === "completed" || state === "allowed") return good("✓");
  if (state === "failed" || state === "denied") return bad("✗");
  if (state === "running" || state === "background" || state === "waiting") return accent("○");
  return dim("■");
};

/** A directory's names: as given, and as a tool may say it (macOS keeps `/tmp` and `/var` in `/private`). Of another machine it may not be known. */
export function dirsOf({ path, machine }: Place): string[] {
  if (!path) return [];
  const names = [path, path.startsWith("/private/") ? path.slice("/private".length) : `/private${path}`];
  try {
    if (machine === null) names.push(realpathSync(path));
  } catch {
    // Gone since: the names above have to do.
  }
  return [...new Set(names)];
}

/** What tells a call apart whose input is none of command, path, query or address. */
const TELLING = ["cmd", "description", "pattern", "title", "name", "subject", "skill", "prompt", "message", "text", "id"];

/** A call's input as one line; of JSON only the field that tells most, or nothing. */
function inputLine(text: string): string {
  if (!/^\s*(\{\s*("|\}\s*$)|\[\s*("|\{|\]\s*$))/.test(text)) return toolSummary(text);
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    // Cut where it got too long, or no JSON at all: a command may begin like it.
    if (text.trimStart().startsWith("[")) return toolSummary(text);
    input = Object.fromEntries([...text.matchAll(/^ {2}"(\w+)": ("(?:[^"\\]|\\.)*"),?$/gm)].map((m) => [m[1]!, JSON.parse(m[2]!)]));
  }
  if (Array.isArray(input)) return input.every((v) => typeof v === "string") ? input.join(" ") : "";
  const fields = input as Record<string, unknown>;
  return TELLING.map((key) => fields[key]).flatMap((v) => (typeof v === "string" && v.trim() ? [toolSummary(v)] : []))[0] ?? "";
}

/** The one line beside a tool's name: its command, its path under the directory, a patch's files. */
export function summaryOf(step: ChatStep, dirs: string[]): string {
  const files = [...step.text.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => m[1]!);
  const under = (path: string) => {
    const dir = dirs.map((d) => (d.endsWith("/") ? d : `${d}/`)).find((d) => path.startsWith(d));
    return dir ? path.slice(dir.length) : path;
  };
  if (files.length) return oneLine(files.map(under).join(", "));
  const text = inputLine(step.text);
  return oneLine(toolVariant(step.name) === "bash" ? text : under(text));
}

export const toolName = (step: ChatStep, t: Strings): string => t.tool[toolVariant(step.name)] ?? oneLine(step.name.replace(/^mcp__(.+?)__/, "$1 "));

/** Output without the blank lines around it. */
export const outputLines = (step: ChatStep): string[] => {
  const text = clean(step.output).replace(/^(?:[ ]*\n)+/, "").trimEnd();
  return text ? text.split("\n") : [];
};

function toolLines(step: ChatStep, c: StepContext, width: number): string[] {
  const said = step.state === "completed" ? "" : ` · ${c.t.state[step.state] ?? step.state}`;
  const colour = step.state === "failed" ? bad : dim;
  const name = toolName(step, c.t);
  const summary = truncateToWidth(summaryOf(step, c.dirs), Math.max(4, width - 3 - Bun.stringWidth(name) - Bun.stringWidth(said)), "…");
  const head = `${mark(step.state)} ${name}${summary && ` ${dim(summary)}`}${colour(said)}`;
  const command = toolVariant(step.name) === "bash" || toolVariant(step.name) === "code";
  if (!command && step.state !== "failed") return [truncateToWidth(head, width, "…")];
  const out = outputLines(step);
  const hidden = out.length > OUTPUT_LINES + 1 ? out.length - OUTPUT_LINES : 0;
  // A command says how it went at its end, any other failure at its start.
  const shown = !hidden ? out : command ? out.slice(-OUTPUT_LINES) : out.slice(0, OUTPUT_LINES);
  const more = !hidden ? [] : [command ? c.t.earlierLines(hidden) : c.t.moreLines(hidden)];
  return [head, ...(command ? [...more, ...shown] : [...shown, ...more]).map((line) => `    ${dim(line)}`)].map((line) => truncateToWidth(line, width, "…"));
}

/** A run of reads and searches as one row: how many, and which one runs now. */
function readsLine(steps: ChatStep[], c: StepContext, width: number): string {
  const reads = steps.filter((s) => toolVariant(s.name) === "read").length;
  const now = steps.findLast((s) => s.state === "running");
  const words = [...(reads ? [c.t.reads(reads)] : []), ...(steps.length > reads ? [c.t.searches(steps.length - reads)] : [])].join(c.lang === "zh" ? "，" : ", ");
  return truncateToWidth(`${mark(now ? "running" : "completed")} ${words[0]!.toUpperCase()}${words.slice(1)}${now ? dim(` · ${c.t.state.running} ${summaryOf(now, c.dirs)}`) : ""}`, width, "…");
}

export const isRead = (step: ChatStep): boolean => step.kind === "tool" && ["read", "search"].includes(toolVariant(step.name)) && (step.state === "completed" || step.state === "running");

function delegationLines(step: ChatStep, c: StepContext, width: number): string[] {
  const d = step.delegation;
  const id = c.t.delegation(step.delegationId ?? 0);
  if (!d) return [truncateToWidth(`${accent("→")} ${id} ${dim(oneLine(step.text))}`, width, "…")];
  const state = d.state === "running" || d.state === "waiting" ? accent("○") : d.state === "done" ? good("✓") : bad("✗");
  return [
    truncateToWidth(`${state} ${id} → ${c.t.pair(oneLine(d.to.title || d.to.role), oneLine(d.label))} · ${c.t.delegationState[d.state]}`, width, "…"),
    ...d.asking.map((line) => truncateToWidth(`    ${c.t.pair(warn(c.t.delegationState.waiting), oneLine(line))}`, width, "…")),
  ];
}

/** An approval once it is settled; while it waits it is asked below the conversation (approval.ts). */
function approvalLines(step: ChatStep, c: StepContext, width: number): string[] {
  if (step.state === "waiting") return [];
  if (step.questions?.length) {
    return step.questions.flatMap((q) => {
      const answer = step.answers?.[q.id]?.map(oneLine).join(", ");
      return hang(answer ? `${good("✓")} ` : `${dim("■")} `, "  ", `${oneLine(q.question || q.header)} ${answer ? accent(answer) : dim(c.t.skipped)}`, width, 2);
    });
  }
  const said = c.lang === "zh" && step.zh ? step.zh.title : step.text;
  return [truncateToWidth(`${mark(step.state)} ${c.t.state[step.state] ?? step.state} ${dim(c.t.pair(oneLine(step.name), oneLine(said)))}`, width, "…")];
}

/** One step, or one run of reads, and the lines it last came to: a step that did not change is not drawn again. */
export class StepLines {
  private steps: ChatStep[] = [];
  private width = 0;
  private live = false;
  private lines: string[] = [];
  private markdown?: Markdown;

  render(steps: ChatStep[], live: boolean, c: StepContext, width: number): string[] {
    const same = width === this.width && live === this.live && steps.length === this.steps.length && steps.every((step, i) => {
      const old = this.steps[i]!;
      return step === old || (step.id === old.id && step.name === old.name && step.questions === old.questions && step.text === old.text && step.output === old.output && step.state === old.state && step.delegation === old.delegation && step.answers === old.answers);
    });
    if (!same) this.lines = this.draw(steps, live, c, width);
    [this.steps, this.live, this.width] = [steps, live, width];
    return this.lines;
  }

  private draw(steps: ChatStep[], live: boolean, c: StepContext, width: number): string[] {
    const step = steps[0]!;
    if (steps.length > 1) return [readsLine(steps, c, width)];
    if (step.kind === "tool") return toolLines(step, c, width);
    if (step.kind === "approval") return approvalLines(step, c, width);
    if (step.kind === "delegation") return delegationLines(step, c, width);
    if (step.kind === "steer") return [...personLines(step.text, width), dim(`  ${c.t.added}`)];
    if (step.kind === "notice") return hang(dim("• "), "  ", dim(c.t.pair(c.t.notice, oneLine(step.text))), width, 2);
    // Kept while the text streams, so each delta lays out only the last block again.
    this.markdown ??= new Markdown("", 0, 0, markdownTheme);
    this.markdown.setText(clean(splitChoices(step.text, live && step.state === "running").text).trimEnd());
    // Without the blanks Markdown fills its lines with: they would be copied, and wrap in a narrower window.
    return this.markdown.render(width).map((line) => line.replace(/ +$/, ""));
  }
}

/** The person's words, set off from the answer by the mark before them and their weight. */
export const personLines = (text: string, width: number): string[] =>
  clean(text).trim().split("\n").flatMap((line, i) => hang(i ? "  " : accent("❯ "), "  ", line ? `\x1b[1m${line}\x1b[22m` : " ", width, 2));
