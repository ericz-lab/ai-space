import { IMAGES_ALONE } from "../../space/agents/images.ts";
import type { ChatImage, TurnImage } from "../chat-images.ts";
import { SHOW_RE } from "../../space/components/types.ts";
import { splitChoices } from "../../space/agents/choices.ts";
import type { DelegationView } from "../../space/agents/delegation-view.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import type { AppInfo } from "../api.ts";
import type { ChatJob } from "../../space/agents/steps.ts";
import type { HistoryMessage } from "../develop/develop-api.ts";
import { commandOf } from "../develop/develop-composer-rules.ts";
import { filePath, toolKind, turnChanges, turnsBeforeRun, type DevStep, type DevTurn, type ToolStep } from "../develop/develop-turns.ts";
import type { TodoItem } from "../../space/agents/todos.ts";
import type { Lang } from "../i18n.ts";
import { liveWords, personWords } from "../orders-rules.ts";
import { errorSaid, repeatsError } from "./failure-words.ts";
import type { SeenTurn } from "./talk-state.ts";

/**
 * How the shell draws a conversation's turns (docs/unified-shell.md#the-shell): the work behind one
 * quiet line, and in the order they came the few things the person reads or answers. Pure: the
 * turns are Develop's (develop-turns.ts), whoever answered.
 */

export type Shown = { kind: "widget" | "component" | "dashboard" | "app"; id: string };
type Step<K extends DevStep["kind"]> = Extract<DevStep, { kind: K }>;
export type Block =
  | { kind: "text"; id: string; text: string; live: boolean }
  | { kind: "show"; id: string; show: Shown }
  | { kind: "child"; id: string; delegation: number; view?: DelegationView }
  | { kind: "ask"; id: string; step: Step<"approval"> }
  | { kind: "added"; id: string; text: string; images?: TurnImage[] }
  /** The line for what was done from here to the next message: `steps` behind it, `last` when none follows. */
  | { kind: "work"; id: string; steps: DevStep[]; last: boolean; /** Children sent out in it. */ sent: number }
  /** The steps the agent wrote down for itself, as they stand now. */
  | { kind: "list"; id: string; items: TodoItem[] }
  | { kind: "compact"; id: string; step: Step<"compact"> };
/** One turn as drawn: `work` is all that stands behind its lines, `blocks` in reading order. */
export type LaidTurn = { turn: DevTurn; work: DevStep[]; blocks: Block[]; /** The answers its last words offer, once it ended well. */ choices: string[] };

const showKey = (s: Shown) => `${s.kind}:${s.id}`;
const isShown = (kind: string | undefined): kind is Shown["kind"] => kind === "widget" || kind === "component" || kind === "dashboard" || kind === "app";

const FENCE = /^\s*(?:```|~~~)/;
/** What a tool's output, or the agent's words, ask to show; and the words without those lines. In `words` a code block is an example. */
export function showLines(text: string, words = false): { shown: Shown[]; text: string } {
  const shown: Shown[] = [];
  if (!text.includes("[[show ")) return { shown, text };
  let code = false;
  const rest = text.split("\n").map((line) => {
    if (words && FENCE.test(line)) code = !code;
    const m = code ? null : SHOW_RE.exec(line);
    if (!m || !isShown(m[1]) || !m[2]) return line;
    shown.push({ kind: m[1], id: m[2] });
    return "";
  });
  return shown.length ? { shown, text: rest.join("\n").replace(/\n{3,}/g, "\n\n").trim() } : { shown, text };
}

const says = (s: DevStep, clean: (text: string) => string) => s.kind === "text" && !!splitChoices(clean(s.text), s.live).text.trim();
/** Where somebody stopped following a turn: at its text `text`, counted from 0, which said `words` then and stands in part `part`. `before`: the parts that came in front of the turn since. */
export type Kept = { text: number; words: string; part: number; before: number };
/** The texts of a turn, and which part of it each stands in. */
const textsOf = (turn: DevTurn, clean: (text: string) => string) => {
  let part = 0;
  return turn.steps.flatMap((s) => (s.kind === "steer" ? (part++, []) : s.kind === "text" && says(s, clean) ? [{ words: s.text, part }] : []));
};
/** Its newest text: what `layTurn` keeps from, for a reader who stops following here. */
export function keptAt(turn: DevTurn, clean: (text: string) => string): Kept {
  const texts = textsOf(turn, clean);
  return { text: Math.max(0, texts.length - 1), words: "", part: 0, ...texts.at(-1), before: 0 };
}
/** The same place in the turn as it is now: its beginning may have come since (Show earlier steps, the transcript of a turn that was seen in part). */
export function keptIn(turn: DevTurn, clean: (text: string) => string, kept: Kept): Kept {
  const texts = textsOf(turn, clean);
  if (texts[kept.text]?.words.includes(kept.words)) return kept;
  const text = texts.findLastIndex((x) => x.words.includes(kept.words));
  if (text < 0) return kept;
  const { part } = texts[text]!;
  return { ...kept, text, part, before: kept.before + part - kept.part };
}

/**
 * A turn's words and what stands on its own; everything else is work. A message added to the turn
 * ends one part of it and begins the next: each part has its own line for its work, over its own
 * words, so what stood above the message stays as it was and what is done after it stands below. A
 * part says its newest text, so what it said on the way folds as the next text begins; the last part
 * of an ended turn says its closing texts (or, when it ended on a call, the last thing it said).
 * `kept`: from this text of the turn on all of them stand: somebody is reading there. Parts that came
 * before it since are numbered down from 0, so what is on the page keeps its name.
 * `list`: the steps it wrote down (develop-turns.ts readTodos). They stand once, under the line of the
 * part they were first written in, and the calls that wrote them are in no line: they would only say it again.
 */
export function layTurn(whole: DevTurn, clean: (text: string) => string = (x) => x, kept?: Kept, list?: TodoItem[]): LaidTurn {
  const wrote = (s: DevStep) => s.kind === "tool" && toolKind(s.name) === "todo";
  const turn = list ? { ...whole, steps: whole.steps.filter((s) => !wrote(s)) } : whole;
  const first = list ? whole.steps.findIndex(wrote) : -1;
  let listed = first < 0 ? -1 : whole.steps.slice(0, first).filter((s) => s.kind === "steer").length;
  const work: DevStep[] = [];
  const blocks: Block[] = [];
  const shows = (list: Shown[]) => {
    for (const show of list) if (!blocks.some((b) => b.kind === "show" && showKey(b.show) === showKey(show))) blocks.push({ kind: "show", id: `show:${showKey(show)}`, show });
  };
  let before = 0;
  // Named by their place in the turn: the stream and the transcript number their steps differently, and
  // a block keeps its element when the one takes the other's place.
  const part = (steps: DevStep[], n: number, last: boolean) => {
    let tail = steps.length;
    while (last && turn.end !== "running" && tail > 0 && steps[tail - 1]!.kind === "text") tail--;
    // Which text of the turn each step is, and the first that stands: later ones are named by how far they are from it.
    const nth = steps.map((s) => (says(s, clean) ? before++ : -1));
    const newest = nth.findLastIndex((k) => k >= 0);
    const first = kept ? nth.findIndex((k) => k >= kept.text) : -1;
    const main = first < 0 ? newest : first;
    const line: Extract<Block, { kind: "work" }> = { kind: "work", id: `work:${n}`, steps: [], last, sent: 0 };
    const at = blocks.push(line) - 1;
    if (list && listed-- === 0) blocks.push({ kind: "list", id: "list", items: list });
    steps.forEach((s, i) => {
      if (s.kind === "text") {
        const { shown, text } = showLines(splitChoices(clean(s.text), s.live).text, true);
        if (i >= main || i >= tail) {
          if (text.trim()) blocks.push({ kind: "text", id: i === main ? `say:${n}` : `say:${n}:${nth[i]! - nth[main]!}`, text, live: s.live });
        } else if (text.trim()) line.steps.push(s);
        return shows(shown);
      }
      if (s.kind === "approval" && s.state === "waiting") return void blocks.push({ kind: "ask", id: s.id, step: s });
      if (s.kind === "compact") return void blocks.push({ kind: "compact", id: s.id, step: s });
      if (s.kind === "delegation") {
        line.sent++;
        return void blocks.push({ kind: "child", id: s.id, delegation: s.delegation, ...(s.view ? { view: s.view } : {}) });
      }
      line.steps.push(s);
      if (s.kind === "tool") shows(showLines(s.output).shown);
    });
    // Nothing was done in it: no line, but for a turn that runs or did not end well, which says so on its last.
    if (!line.steps.length && (!last || turn.end === "done")) blocks.splice(at, 1);
    work.push(...line.steps);
  };
  let from = 0;
  let n = kept ? -kept.before : 0;
  for (const [i, s] of turn.steps.entries()) {
    if (s.kind !== "steer") continue;
    part(turn.steps.slice(from, i), n, false);
    blocks.push({ kind: "added", id: `added:${n++}`, text: s.text, ...(s.images ? { images: s.images } : {}) });
    from = i + 1;
  }
  part(turn.steps.slice(from), n, true);
  const closing = turn.end === "done" ? turn.steps.findLast((s) => s.kind === "steer" || (s.kind === "text" && !!clean(s.text).trim())) : undefined;
  return { turn: whole, work, blocks, choices: closing?.kind === "text" ? splitChoices(clean(closing.text)).choices : [] };
}

/** The conversation's turns; a thing shown in several of them stands in the newest only, one live copy. `kept` and `lists` by the turn's id. */
export function layTurns(turns: DevTurn[], clean?: (text: string) => string, kept?: ReadonlyMap<string, Kept>, lists?: ReadonlyMap<string, TodoItem[]>): LaidTurn[] {
  const laid = turns.map((t) => layTurn(t, clean, kept?.get(t.id), lists?.get(t.id)));
  const seen = new Set<string>();
  for (const l of laid.toReversed()) {
    l.blocks = l.blocks.filter((b) => b.kind !== "show" || !seen.has(showKey(b.show)));
    for (const b of l.blocks) if (b.kind === "show") seen.add(showKey(b.show));
  }
  return laid;
}

/** A result can repeat a delegation from an earlier run. Update its original card in place,
 * keeping untouched turns referentially stable as the live response grows. */
export function mergeChildren(turns: LaidTurn[]): LaidTurn[] {
  const first = new Map<number, Block>();
  const latest = new Map<number, DelegationView>();
  let repeated = false;
  for (const turn of turns) for (const block of turn.blocks) {
    if (block.kind !== "child") continue;
    if (first.has(block.delegation)) repeated = true;
    else first.set(block.delegation, block);
    if (block.view) latest.set(block.delegation, block.view);
  }
  if (!repeated) return turns;
  return turns.map((turn) => {
    if (!turn.blocks.some((b) => b.kind === "child")) return turn;
    const blocks = turn.blocks.filter((b) => b.kind !== "child" || first.get(b.delegation) === b).map((b) => {
      if (b.kind !== "child") return b;
      const view = latest.get(b.delegation);
      return view && view !== b.view ? { ...b, view } : b;
    });
    return blocks.length === turn.blocks.length && blocks.every((b, i) => b === turn.blocks[i]) ? turn : { ...turn, blocks };
  });
}

/** The Director writes a status line the person does not need (docs/orders.md); every other agent's words stand. */
export const cleanFor = (agent: string) => (agent === "space/director" ? liveWords : (x: string) => x);
/**
 * What was asked, without the label an order or a delegation's brief carries (agents/delegations.ts). Of the line above a
 * chat app's message (messengers/text.ts) only who wrote it is left.
 */
export const personText = (turn: DevTurn): string | null =>
  turn.person === null ? null : personWords(turn.person).replace(/^〔Delegation #\d+ · from [^〕]*〕\s*/, "").replace(/^〔From ([^·〕]+) · ([^·〕]+) · written by a person [^〕]*〕\n/, "$2 · $1\n") || turn.person;

/**
 * Where the turn that runs begins in a transcript read while it ran, or its length when it is not in it
 * yet; `from`: the turns known to be before it, for the same words may have been said earlier.
 */
export function startOfRun(turns: DevTurn[], message: string | null, from: number): number {
  const own = (message ?? "").trim();
  if (!own) return turns.length;
  // A compaction has no message to find: the transcript may end with its mark.
  if (commandOf(own)) return Math.max(from, turnsBeforeRun(turns, own).length);
  const at = turns.findLastIndex((t, i) => i >= from && !!t.person?.includes(own));
  return at < 0 ? turns.length : at;
}

/**
 * The transcript with the turns seen here to their end: a turn it holds takes what only the stream
 * said (time, tokens, cost, the cards' token, pictures, the error) and the id it was drawn under, so
 * it stays the same turn on the page; one it does not hold yet, or never will (a runtime without a
 * transcript), is kept after it. One whose place is known (`at`) is the turn there whatever it says:
 * a transcript read while the turn ran holds a part of it.
 */
export function withEnded(history: DevTurn[], ended: SeenTurn[]): DevTurn[] {
  // From the newest back, for the same words may be said twice; without a place, an answer that differs is another turn's.
  const at = new Map<DevTurn, number>();
  let before = history.length;
  for (const e of ended.toReversed()) {
    const own = e.person?.trim();
    const closing = closingText(e);
    const from = e.at;
    // A compaction the person asked for says nothing: it is known by its mark.
    const compacted = !own && !closing && marked(e);
    const begun = (t: DevTurn | undefined) => !!t && (compacted ? marked(t) : own ? !!t.person?.includes(own) : t.person === null);
    const found = from !== undefined
      ? from < before && begun(history[from]) ? from : history.findLastIndex((t, i) => i > from && i < before && begun(t))
      : history.findLastIndex((t, i) => i < before && begun(t) && (compacted || (own ? [closing, ""].includes(closingText(t)) : !!closing && closingText(t) === closing)));
    if (found < 0) continue;
    at.set(e, found);
    before = found;
  }
  if (!ended.length) return history;
  const out: DevTurn[] = [];
  let next = 0;
  let waiting: DevTurn[] = [];
  for (const e of ended) {
    const found = at.get(e);
    if (found === undefined) {
      waiting.push(e);
      continue;
    }
    // One the transcript lacks stands where it was seen: before the next one it has.
    out.push(...history.slice(next, found), ...waiting, merged(history[found]!, e));
    waiting = [];
    next = found + 1;
  }
  return [...out, ...history.slice(next), ...waiting];
}

/**
 * A transcript does not say how a turn ended: words sent after one that was stopped between its
 * calls read as added to it. Those a run was started with (`said`) begin a turn of their own.
 */
export function splitAtRuns(history: DevTurn[], said: string[]): DevTurn[] {
  const starts = new Set(said.map((s) => s.trim()).filter(Boolean));
  if (!starts.size) return history;
  return history.flatMap((t) => {
    const out: DevTurn[] = [];
    let from = 0;
    let person = t.person;
    const cut = (to: number, end: DevTurn["end"]) => out.push(out.length ? { id: `${t.id}:${out.length}`, person, steps: t.steps.slice(from, to), end } : { ...t, steps: t.steps.slice(from, to), end });
    for (const [i, s] of t.steps.entries()) {
      if (s.kind !== "steer" || !starts.has(s.text.trim())) continue;
      cut(i, "interrupted");
      from = i + 1;
      person = s.text;
    }
    if (!out.length) return [t];
    cut(t.steps.length, t.end);
    return out;
  });
}

/** A turn of the transcript with what only the stream said of it. */
const merged = (t: DevTurn, e: DevTurn): DevTurn => withPictures({
  ...t,
  id: e.id,
  // Read as the turn ends, a transcript may still lack its last steps; some never name a call.
  ...(e.steps.length >= t.steps.length ? { steps: e.steps } : {}),
  ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
  ...(t.startedAt === undefined && e.startedAt !== undefined ? { startedAt: e.startedAt, ...(e.endedAt !== undefined ? { endedAt: e.endedAt } : {}) } : {}),
  ...(e.usage ? { usage: e.usage } : {}),
  ...(e.costUsd !== undefined ? { costUsd: e.costUsd } : {}),
  ...(e.cards ? { cards: e.cards } : {}),
  // What this page sent is here already; the transcript only names it.
  ...(e.images ? { images: e.images } : {}),
  ...(e.error ? { error: e.error } : {}),
  ...(e.run ? { run: e.run } : {}),
  ...(e.end !== "done" ? { end: e.end } : {}),
}, "", [], t);

/**
 * Whether `turn` is what `run` asked. A run may die before its message reaches the transcript, and the newest turn
 * there is then an earlier one: it did not fail, and sending it again would ask something else.
 */
export function isTurnOf(turn: DevTurn | undefined, run: { id: string; message: string; startedAt: number; error: string }): boolean {
  if (!turn || turn.end === "running") return false;
  if (turn.run) return turn.run.id === run.id;
  const own = run.message.trim();
  if (own ? !turn.person?.includes(own) : turn.person !== null) return false;
  if (turn.startedAt !== undefined) return turn.startedAt >= run.startedAt - 1000;
  // The same words may be said twice: without a time, one that has an answer of its own is an earlier one.
  const closing = closingText(turn);
  return !closing || !!errorSaid(closing) || repeatsError(closing, run.error);
}

/** A message with pictures this page sent, and the run it began or was added to. */
export type SentPictures = { run: string; text: string; images: ChatImage[]; added?: true };

/**
 * A turn seen here with its pictures, of which a run's stream says nothing: those this page sent in `run`, else
 * those the transcript's turn (`told`) names.
 */
export function withPictures(turn: DevTurn, run: string, sent: SentPictures[], told?: DevTurn): DevTurn {
  const mine = sent.filter((s) => s.run === run);
  const images = turn.images ?? mine.find((s) => !s.added)?.images ?? told?.images;
  const left = [
    ...mine.flatMap((s) => (s.added ? [{ text: s.text.trim() || IMAGES_ALONE, images: s.images as TurnImage[] }] : [])),
    ...(told?.steps ?? []).flatMap((s) => (s.kind === "steer" && s.images ? [{ text: s.text.trim(), images: s.images }] : [])),
  ];
  let changed = false;
  const steps = !left.length ? turn.steps : turn.steps.map((s) => {
    if (s.kind !== "steer" || s.images) return s;
    const at = left.findIndex((x) => x.text === s.text.trim());
    if (at < 0) return s;
    changed = true;
    return { ...s, images: left.splice(at, 1)[0]!.images };
  });
  return changed || images !== turn.images ? { ...turn, steps, ...(images ? { images } : {}) } : turn;
}

const marked = (t: DevTurn): boolean => t.steps.some((s) => s.kind === "compact");
const closingText = (t: DevTurn): string => {
  const last = t.steps.findLast((s) => s.kind === "text");
  return last?.kind === "text" ? last.text.trim() : "";
};

/** The turn that holds message `seq` of the transcript route (what a search hit names); null when it is not there. */
export function turnOfMessage(messages: HistoryMessage[], seq: number, turns: DevTurn[]): string | null {
  const m = messages[seq];
  if (!m) return null;
  const said = m.role === "user" ? m.text : (m.steps?.findLast((s) => s.kind === "text")?.text ?? m.text);
  // The same words may be said twice: the hit's is the nth message that says them.
  const same = messages.slice(0, seq).filter((x) => x.role === m.role && x.text === m.text).length;
  const holds = (t: DevTurn) => (m.role === "user" ? !!t.person?.includes(said) || t.steps.some((s) => s.kind === "steer" && s.text.includes(said)) : t.steps.some((s) => s.kind === "text" && s.text.includes(said)));
  const all = said.trim() ? turns.filter(holds) : [];
  return (all[same] ?? all.at(-1))?.id ?? null;
}

/**
 * Children no turn names (started from elsewhere, or by a command the transcript does not mark): under
 * the turn that was going when each began, else under the newest. `named`: the sessions and runs the turns name.
 */
export function placeChildren(children: ConversationView[], named: ReadonlySet<string>, turns: DevTurn[]): Map<string, ConversationView[]> {
  const by = new Map<string, ConversationView[]>();
  if (!turns.length) return by;
  for (const c of children.toSorted((a, b) => a.createdAt - b.createdAt)) {
    if (named.has(c.sid ?? "") || named.has(c.runId ?? "")) continue;
    const at = turns.findLast((t) => t.startedAt !== undefined && t.startedAt <= c.createdAt) ?? turns.at(-1)!;
    by.set(at.id, [...(by.get(at.id) ?? []), c]);
  }
  return by;
}

/** Calls the agent was not allowed to make in a turn that could not ask (docs/panel.md#chat), each tool once. */
export function deniedTools(turn: DevTurn): string[] {
  const refused = turn.steps.filter((s): s is ToolStep => s.kind === "tool" && s.state === "failed" && /requires approval|permission|not granted|denied/i.test(s.output));
  const answered = turn.steps.some((s) => s.kind === "approval" && s.state === "denied");
  return answered ? [] : [...new Set(refused.map((s) => s.name))];
}

/** The calls the person refused, or that were stopped while they still asked: nothing of them ran. Live the request tells it, in a transcript the words the agent was given (runtimes/claude-live.ts). */
export function refusedCalls(steps: DevStep[]): ToolStep[] {
  const asked = steps.flatMap((s) => (s.kind === "approval" && !s.questions?.length && (s.state === "denied" || s.state === "cancelled") ? [s.title] : []));
  return steps.filter((s): s is ToolStep => s.kind === "tool" && s.state !== "completed" && (s.output.startsWith("The user declined this action") || asked.some((what) => !!what && (what === s.input.command || what === filePath(s.input)))));
}

/**
 * The apps a turn made, built or changed, for "open it beside": a file under the app's source or
 * package, or a `space app` command that names it. Only apps the panel lists.
 */
export function touchedApps<A extends Pick<AppInfo, "name" | "peer">>(turn: DevTurn, apps: A[], machine: string | null): A[] {
  const names = new Set<string>();
  for (const f of turnChanges(turn)) {
    const m = /(?:^|\/)(?:apps|app-src)\/([a-z0-9][a-z0-9-]*)\//.exec(f.path);
    if (m) names.add(m[1]!);
  }
  for (const s of turn.steps) {
    if (s.kind !== "tool" || s.state === "failed" || toolKind(s.name) !== "bash" || typeof s.input.command !== "string") continue;
    for (const m of s.input.command.matchAll(/\bspace\s+app\s+(?:create|build|install|upgrade|new)\s+(?:--?\S+\s+)*([a-z0-9][a-z0-9-]*)/g)) names.add(m[1]!);
  }
  return apps.filter((a) => names.has(a.name) && (a.peer ?? null) === machine);
}

/** What a step is about, in a few words: the command's own description, a file's name, a search. */
export function stepAbout(step: DevStep | undefined): string {
  if (step?.kind !== "tool") return "";
  const first = (v: unknown) => (typeof v === "string" ? (v.split("\n").find((l) => l.trim())?.trim() ?? "") : "");
  const path = filePath(step.input);
  const about = first(step.input.description) || (path ? path.replace(/\\/g, "/").split("/").pop()! : "") || first(typeof step.input.command === "string" ? bareCommand(step.input.command) : "") || first(step.input.pattern) || first(step.input.query) || first(step.input.url) || step.name.replace(/^mcp__(.+?)__/, "$1 ");
  return about.length > 80 ? `${about.slice(0, 79)}…` : about;
}

/** The command inside the shell a runtime wraps it in (`/bin/zsh -lc '\u2026'`); any other command as it is. */
export function bareCommand(command: string): string {
  const m = /^\s*(?:\S*\/)?(?:ba|z|da)?sh\s+-l?i?c\s+([\s\S]+?)\s*$/.exec(command);
  if (!m) return command;
  const arg = m[1]!;
  const single = /^'((?:[^']|'\\''|'"'"')*)'$/.exec(arg);
  if (single) return single[1]!.replace(/'\\''|'"'"'/g, "'");
  const double = /^"((?:[^"\\]|\\[\s\S])*)"$/.exec(arg);
  if (double) return double[1]!.replace(/\\(["\\$`])/g, "$1");
  return /^[\w./:@%+=,-]+$/.test(arg) ? arg : command;
}

/** A sentence short enough to head a card; a tool's long description is not. */
const HEADS = 160;

/** How a request reads: the question that heads it (`title`: its own words, in `name`), the thing it is about, and why. */
export type AskWords = { head: "run" | "change" | "open" | "use" | "title"; name: string; what: string; why: string };
export function askWords(step: Pick<Step<"approval">, "name" | "title" | "detail" | "zh">, lang: Lang = "en"): AskWords {
  // ai-space's own requests are sentences already, in both languages: what will happen, then what it is about.
  if (/^(tool|space|ai space)$/i.test(step.name) || !step.name) {
    const said = lang === "zh" && step.zh ? { ...step.zh } : step;
    return { head: "title", name: said.title || step.name, what: "", why: said.detail ?? "" };
  }
  const kind = toolKind(step.name);
  const what = kind === "bash" ? bareCommand(step.title) : step.title;
  const said = step.detail.trim();
  // The runtime's own sentence says more than "Run this command?"; "Edit README.md" says no more than its path.
  if (said && what && kind !== "edit" && kind !== "write" && said.length <= HEADS && !said.includes("\n")) return { head: "title", name: said, what, why: "" };
  const rest = { name: step.name, what, why: step.detail };
  if (kind === "bash") return { head: "run", ...rest };
  if (kind === "edit" || kind === "write") return { head: "change", ...rest };
  if (kind === "web") return { head: "open", ...rest };
  return { head: "use", ...rest, name: step.name.replace(/^mcp__(.+?)__/, "$1 · ") };
}

/** Background work whose end the job list knows (docs/panel.md#chat): the call that started it takes that state. */
export function withJobs(turn: DevTurn, jobs: Pick<ChatJob, "toolUseId" | "status">[]): DevTurn {
  let changed = false;
  const steps = turn.steps.map((s) => {
    if (s.kind !== "tool" || s.state !== "background") return s;
    const end = jobs.find((j) => j.toolUseId === s.id)?.status;
    if (!end || end === "running") return s;
    changed = true;
    return { ...s, state: end };
  });
  return changed ? { ...turn, steps } : turn;
}
