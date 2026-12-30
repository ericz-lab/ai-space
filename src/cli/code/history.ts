import { type Decoder, array, boolean, lenient, object, oneOf, optional, string, tagged } from "../../space/decode.ts";
import { type ChatStep, historySteps } from "../../space/agents/steps.ts";
import type { CodeTurn } from "./types.ts";

/** A conversation's transcript (`GET …/sessions/:sid`) as the turns the screen draws. */

const step = tagged("kind", {
  text: object({ kind: oneOf(["text"]), text: string }),
  tool: object({ kind: oneOf(["tool"]), name: string, input: string, output: string, failed: boolean }),
  notice: object({ kind: oneOf(["notice"]), text: string, detail: string }),
  compact: object({ kind: oneOf(["compact"]) }),
});
const message = tagged("role", {
  user: object({ role: oneOf(["user"]), text: string, added: optional(boolean), turnId: optional(string) }),
  ai: object({ role: oneOf(["ai"]), text: string, steps: optional(some(step)) }),
});
export const transcript = object({ messages: some(message) });
type Message = ReturnType<typeof message>;

/** An array without the entries this version cannot read: a newer machine's are left out, not the whole. */
export function some<T>(item: Decoder<T>): Decoder<T[]> {
  return (raw, path) => array(lenient(item))(raw, path).flatMap((v) => (v === undefined ? [] : [v]));
}

/** What stands in a turn where its context was compacted. */
export const COMPACTED = "The conversation so far was summarized.";
/** A runtime's own note where the person stopped a turn. */
const INTERRUPTED = /^\s*\[Request interrupted by user/;

/**
 * The transcript up to a turn that still runs on it: it is written as the turn goes, so it may hold the turn
 * already, from its own message on (`historyBeforeRun` in src/web/run-follow.ts). A turn the agent began by itself has none.
 */
export function beforeRun(messages: Message[], running: string): Message[] {
  const own = running.trim();
  const at = own ? messages.findLastIndex((m) => m.role === "user" && !m.added && m.text.includes(own)) : -1;
  return at < 0 ? messages : messages.slice(0, at);
}

export function turnsOf(messages: Message[]): CodeTurn[] {
  const turns: CodeTurn[] = [];
  let turnId: string | undefined;
  const open = (person: string | null): CodeTurn => {
    const turn: CodeTurn = { id: `history:${turns.length}`, person, steps: [], end: "done" };
    turns.push(turn);
    return turn;
  };
  for (const m of messages) {
    const last = turns.at(-1);
    if (m.role === "ai") {
      const turn = last ?? open(null);
      const said = (m.steps?.length ? m.steps : [{ kind: "text" as const, text: m.text }]).map((s) => (s.kind === "compact" ? { kind: "notice" as const, text: COMPACTED, detail: "" } : s));
      turn.steps.push(...numbered(turn, historySteps(said)));
    } else if (last && INTERRUPTED.test(m.text)) last.end = "stopped";
    // Written while the turn ran: marked so (Claude Code), or another message of the same turn (Codex).
    else if (last && (m.added || (m.turnId !== undefined && m.turnId === turnId))) last.steps.push(...numbered(last, [{ id: "", kind: "steer", name: "", text: m.text, output: "", state: "completed" }]));
    else {
      turnId = m.turnId;
      open(m.text);
    }
  }
  return turns;
}

const numbered = (turn: CodeTurn, steps: ChatStep[]): ChatStep[] => steps.map((s, i) => ({ ...s, id: `history:${turn.steps.length + i}` }));
