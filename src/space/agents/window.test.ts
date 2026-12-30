import { expect, test } from "bun:test";
import { type HistoryMessageLike, buildTurns, messagesToEvents } from "../../web/develop/develop-turns.ts";
import { linesPart, messagesPart } from "./window.ts";

const ask = (query: string) => new Request(`http://space.test/transcript${query}`);

/** The same numbers in the same order each time. */
function dice(seed: number) {
  let s = seed;
  return (n: number) => (s = (s * 1103515245 + 12345) & 0x7fffffff) % n;
}

const FORMS: ((n: number) => HistoryMessageLike)[] = [
  (n) => ({ role: "user", text: `question ${n}` }),
  (n) => ({ role: "user", text: `added ${n}`, added: true }),
  (n) => ({ role: "user", text: `codex ${n}`, turnId: `t${n >> 2}` }),
  () => ({ role: "user", text: "<system-reminder>not the person's</system-reminder>" }),
  () => ({ role: "user", text: "[Request interrupted by user]" }),
  (n) => ({ role: "user", text: `<div>question ${n}` }),
  (n) => ({ role: "user", text: `<system-reminder>not the person's</system-reminder> question ${n}` }),
  (n) => ({ role: "ai", text: `answer ${n}` }),
  (n) => ({ role: "ai", text: `answer ${n}`, steps: [{ kind: "text", text: "on it" }, { kind: "tool", name: "Bash", input: "ls", output: "a", failed: false }, { kind: "text", text: `answer ${n}` }] }),
  // Ends on a call: what the person says next may have been added to the turn.
  (n) => ({ role: "ai", text: "", steps: [{ kind: "tool", name: "Read", input: `f${n}`, output: "a", failed: n % 2 === 0 }] }),
  (n) => ({ role: "ai", text: "", steps: [{ kind: "text", text: `before ${n}` }, { kind: "compact" }] }),
];

test("a part of a transcript draws the turns the whole draws there, under the same names", () => {
  let cut = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const roll = dice(seed);
    const all = Array.from({ length: 40 }, (_, n) => FORMS[roll(FORMS.length)]!(n));
    const whole = buildTurns(messagesToEvents(all, undefined, undefined, 0));
    expect(new Set(whole.map((t) => t.id)).size).toBe(whole.length);
    for (const query of ["?turns=2", "?turns=5", "?since=20", "?turns=3&before=30", "?turns=9&since=33"]) {
      const { messages, from, total } = messagesPart(ask(query), all);
      expect(total).toBe(40);
      const to = from! + messages.length;
      expect(messages).toEqual(all.slice(from, to));
      if (from! > 0) cut++;
      if (to < 40) continue;
      const part = buildTurns(messagesToEvents(messages, undefined, undefined, from));
      expect(part).toEqual(whole.slice(-part.length));
      if (from! > 0) expect(part[0]!.person).toBeString();
    }
  }
  expect(cut).toBeGreaterThan(500);
});

test("the same of Claude Code's own lines", () => {
  const line = (n: number, k: number, open: string[]) => {
    const user = (content: unknown, over = {}) => ({ type: "user", uuid: `u${n}`, message: { content }, ...over });
    const ai = (content: unknown) => ({ type: "assistant", uuid: `u${n}`, message: { content } });
    switch (k) {
      case 0: return user(`question ${n}`);
      case 1: return user([{ type: "text", text: "<system-reminder>the runtime's</system-reminder>" }, { type: "text", text: `<p>question ${n}` }]);
      case 2: return user(`the start of a run ${n}`, { turn: { runId: `r${n}` } });
      case 3: return user(`added ${n}`, { steer: true });
      case 4: return user("the runtime's own", { isMeta: true });
      case 5: return user("[Request interrupted by user]");
      case 6: return ai([{ type: "text", text: `answer ${n}` }]);
      case 7: return open.push(`c${n}`), ai([{ type: "tool_use", id: `c${n}`, name: "Bash", input: { command: "ls" } }]);
      case 8: return open.length ? user([{ type: "tool_result", tool_use_id: open.pop(), content: "a" }]) : ai([{ type: "text", text: "." }]);
      default: return { type: "system", subtype: "compact_boundary", uuid: `u${n}`, compactMetadata: { trigger: "auto" } };
    }
  };
  let cut = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const roll = dice(seed), open: string[] = [];
    const all = Array.from({ length: 50 }, (_, n) => line(n, roll(10), open));
    const whole = buildTurns(all);
    for (const query of ["?turns=2", "?turns=6", "?since=25"]) {
      const { events, from } = linesPart(ask(query), all);
      if (from! > 0) cut++;
      const part = buildTurns(events);
      expect(part).toEqual(whole.slice(-part.length));
    }
  }
  expect(cut).toBeGreaterThan(300);
});

test("how much: the turns asked for, fewer when they are long, never less than two; the whole when nothing is asked", () => {
  const talk = (turns: number, words: number) => Array.from({ length: turns }, (_, n) => [{ role: "user", text: `q${n}` }, { role: "ai", text: "x".repeat(words) }]).flat();
  const short = talk(30, 10), long = talk(30, 90_000);
  expect(messagesPart(ask("?turns=20"), short)).toMatchObject({ from: 20, total: 60 });
  expect(messagesPart(ask("?turns=20&before=21"), short)).toMatchObject({ from: 0, total: 60, messages: short.slice(0, 21) });
  expect(messagesPart(ask("?turns=20"), long)).toMatchObject({ from: 54, total: 60 });
  expect(messagesPart(ask("?turns=20"), talk(3, 900_000))).toMatchObject({ from: 2 });
  expect(messagesPart(ask("?since=31"), long)).toMatchObject({ from: 30 });
  // Nothing past the end: a conversation that went back since has fewer.
  expect(messagesPart(ask("?turns=20&since=900"), short)).toMatchObject({ from: 56, total: 60 });
  for (const query of ["", "?turns=0", "?turns=many"]) expect(messagesPart(ask(query), short)).toEqual({ messages: short });
  expect(messagesPart(ask("?turns=5"), [])).toEqual({ messages: [], from: 0, total: 0 });
});
