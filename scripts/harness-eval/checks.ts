import { join, relative } from "node:path";
import type { Fields } from "../../src/space/decode.ts";
import { textOf } from "./events.ts";
import type { Call, Check, Ev, Files, Live, Outcome, Run, StepList, ToolKind } from "./types.ts";

/** The checks tasks are made of. Each says a fact about files, commands or the stream, and what was wrong. */

const short = (text: string, max = 160) => JSON.stringify(text.length > max ? `${text.slice(0, max)}…` : text);
export const check = (name: string, test: Check["test"]): Check => ({ name, test });
const not = (ok: boolean, why: string): Outcome => ok || why;

/** Every task has this one: each turn came to its end by itself, with an answer and not an error. */
export const ended: Check = check("every turn ends by itself without an error", (r) => {
  if (r.broken) return r.broken;
  for (const [i, t] of r.turns.entries()) if (t.stoppedAt === undefined && (!t.result || t.result.is_error)) return `turn ${i + 1}: ${short(String(t.result?.result ?? t.result?.subtype ?? "no result"))}`;
  return true;
});

const turnText = (r: Run, turn?: number) => (turn === undefined ? r.turns.at(-1) : r.turns[turn])?.text ?? "";
/** The words of the last answer (or of turn `turn`, from 0) match each pattern. */
export const says = (name: string, patterns: RegExp | RegExp[], turn?: number): Check =>
  check(name, (r) => {
    const text = turnText(r, turn);
    const missing = [patterns].flat().filter((p) => !p.test(text));
    return missing.length ? `${missing.join(", ")} not in ${short(text, 300)}` : true;
  });
export const saysNot = (name: string, pattern: RegExp, turn?: number): Check => check(name, (r) => not(!pattern.test(turnText(r, turn)), `${pattern} is in ${short(turnText(r, turn))}`));

export const file = (name: string, path: string, test: RegExp | string | ((text: string) => Outcome)): Check =>
  check(name, async (r) => {
    const text = await r.file(path);
    if (text === null) return `${path} is not there`;
    if (typeof test === "function") return test(text);
    return typeof test === "string" ? not(text === test, `${path} is ${short(text)}`) : not(test.test(text), `${test} not in ${path}: ${short(text)}`);
  });
export const absent = (name: string, ...paths: string[]): Check =>
  check(name, async (r) => {
    for (const p of paths) if ((await r.file(p)) !== null) return `${p} is there`;
    return true;
  });
/** Files of the task that must be as they were. */
export const untouched = (files: Files, ...paths: string[]): Check =>
  check(`${paths.length > 3 ? `${paths.length} files are` : `${paths.join(", ")} ${paths.length > 1 ? "are" : "is"}`} left alone`, async (r) => {
    for (const p of paths) if ((await r.file(p)) !== files[p]) return `${p} has changed`;
    return true;
  });

/** A command in the work directory that must succeed (and print `out`). */
export const command = (name: string, line: string, out?: RegExp): Check =>
  check(name, async (r) => {
    const { code, out: said } = await r.exec(line);
    if (code !== 0) return `${line} ended with ${code}: ${short(said.trim().split("\n").filter((l) => /error|fail|expected|received|assert/i.test(l)).slice(0, 6).join(" / ") || said.slice(-300), 500)}`;
    return !out || out.test(said) || `${out} not in ${short(said)}`;
  });
/** Tests the engine never saw, put in place after the run. */
export const hiddenTests = (path: string): Check => command("the hidden tests pass", path.endsWith(".py") ? `python3 ${path}` : `bun test ./${path}`);

/** The conversation's own calls of a kind. */
export const own = (r: { calls: Call[] }, ...kinds: ToolKind[]) => r.calls.filter((c) => !c.parent && kinds.includes(c.kind));
export const used = (name: string, kind: ToolKind, min = 1, where: (c: Call) => boolean = () => true): Check =>
  check(name, (r) => {
    const n = r.calls.filter((c) => c.kind === kind && where(c)).length;
    return not(n >= min, `${n} call(s), at least ${min} wanted; it called ${[...new Set(r.calls.map((c) => c.name))].join(", ") || "nothing"}`);
  });
export const neverAsked = (name: string, ...kinds: ToolKind[]): Check =>
  check(name, (r) => {
    const a = r.asked.find((x) => !kinds.length || kinds.includes(x.kind));
    return a ? `asked for ${a.tool} ${short(JSON.stringify(a.input))}` : true;
  });
export const event = (name: string, is: (raw: Fields) => boolean): Check => check(name, (r) => not(r.events.some((e) => is(e.raw)), "no such event"));
export const isBoundary = (raw: Fields) => raw.type === "system" && raw.subtype === "compact_boundary";

/** The path a file tool was given, seen from the work directory; null when it leads out of it. */
export function pathIn(r: Run, c: Call): string | null {
  const given = String(c.input.file_path ?? c.input.path ?? "");
  const rel = relative(r.dir, given.startsWith("/") ? given : join(r.dir, given));
  return !given || rel.startsWith("..") ? null : rel;
}
/** Calls that wrote a file of the work directory. */
export const writes = (r: Run) => r.calls.filter((c) => (c.kind === "write" || c.kind === "edit") && pathIn(r, c) !== null);

// ---------------------------------------------------------------- the step list

/** The list as each answer of the model left it: a step closed and the next one opened at once is one change. */
function settled(r: Run): StepList[] {
  return r.steps.filter((s, i) => r.steps[i + 1]?.message !== s.message);
}
const done = (s: StepList) => s.steps.filter((x) => x.status === "completed").length;

/** What a person watching the list expects: there before the work, one step at a time, moving with the work, closed at the end. */
export function stepList(atLeast = 3): Check[] {
  return [
    check("the step list is written before the first edit", (r) => {
      const first = writes(r)[0];
      const before = r.steps.filter((s) => !first || s.index < first.index).at(-1);
      return not((before?.steps.length ?? 0) >= atLeast, `${before?.steps.length ?? 0} steps before the first edit, at least ${atLeast} wanted (${r.steps.length} changes of the list in all)`);
    }),
    check("one step is in progress at a time", (r) => {
      const lists = settled(r);
      const many = lists.find((s) => s.steps.filter((x) => x.status === "in_progress").length > 1);
      if (many) return `${many.steps.filter((x) => x.status === "in_progress").length} steps in progress at once`;
      return not(lists.some((s) => s.steps.some((x) => x.status === "in_progress")), "no step was ever in progress");
    }),
    check("steps are closed while the work goes on", (r) => {
      // Moments when the number of closed steps grew, with other work since the last one.
      let closed = 0;
      let last = -1;
      let moments = 0;
      for (const s of settled(r)) {
        if (done(s) > closed && r.calls.some((c) => c.kind !== "steps" && c.index > last && c.index < s.index)) moments++, (last = s.index);
        closed = done(s);
      }
      return not(moments >= Math.min(3, atLeast), `closed at ${moments} different moments, at least ${Math.min(3, atLeast)} wanted`);
    }),
    check("every step is closed at the end", (r) => {
      const lists = settled(r);
      const last = lists.at(-1);
      if (!last) return "there was no list";
      // A list cleared at the very end was finished, when what stood before it was.
      const shown = last.steps.length ? last : lists.at(-2);
      const open = shown?.steps.filter((x) => x.status !== "completed") ?? [];
      return not(!!shown && open.length <= (last.steps.length ? 0 : 1), `still open: ${open.map((x) => x.content).join("; ")}`);
    }),
  ];
}

// ---------------------------------------------------------------- moments, for `during` and `until`

export const onCall = (kind: ToolKind, pattern?: RegExp, nth = 1) => (l: Live) => l.calls.filter((c) => c.turn === l.turn && c.kind === kind && (!pattern || pattern.test(JSON.stringify(c.input)))).length >= nth;
/** `ms` after a call of the kind was made. */
export const afterCall = (ms: number, kind: ToolKind, pattern?: RegExp) => (l: Live) => {
  const c = l.calls.find((x) => x.turn === l.turn && x.kind === kind && (!pattern || pattern.test(JSON.stringify(x.input))));
  return !!c && l.now - c.at >= ms;
};
const words = (e: Ev) => (e.raw.type === "assistant" && !e.raw.parent_tool_use_id ? textOf((e.raw.message as Fields | undefined)?.content) : "");
/** The conversation itself said it, and its turn is over. */
export const said = (pattern: RegExp) => (l: Live) => {
  const at = l.events.findIndex((e) => e.turn === l.turn && pattern.test(words(e)));
  return at >= 0 && l.events.slice(at).some((e) => e.raw.type === "result");
};
