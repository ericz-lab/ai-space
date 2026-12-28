/**
 * A long turn for the stand-in runtimes (`testing-live.ts`, `testing-agy.ts`): what a page draws while
 * an agent works for minutes, at a pace a test can wait for. The message is
 * `long:<rounds>:<ms>[:child]`: each round says a few streamed words, then runs a command that takes
 * two beats of `<ms>`; the closing answer is streamed too, and is longer than a phone's screen.
 * `child` hands work to another agent of the Space in the first round, as `space delegate start` does.
 */

/** How a protocol says each thing, and records it. */
export type LongTurn = {
  /** A piece of the message being written. */
  delta(text: string): void;
  /** That message, whole. */
  said(text: string): void;
  call(id: string, command: string): void;
  result(id: string, command: string, output: string): void;
  /** Take in what the person added meanwhile. */
  hear(): void;
  /** The turn was not stopped. */
  going(): boolean;
};

export const isLong = (asks: string): boolean => /^long:\d+:\d+(:child)?$/.test(asks);

async function write(t: LongTurn, text: string, beat: number): Promise<void> {
  const words = text.split(/(?<=\s)/);
  for (let i = 0; i < words.length && t.going(); i += 6) {
    t.delta(words.slice(i, i + 6).join(""));
    await Bun.sleep(beat / 8);
  }
  if (t.going()) t.said(text);
}

/** Plays the turn to its closing words; false when it was stopped on the way. */
export async function playLong(asks: string, t: LongTurn): Promise<boolean> {
  const [, rounds = "1", ms = "100", child] = asks.split(":");
  const beat = Number(ms);
  const n = Date.now().toString(36);
  for (let i = 1; i <= Number(rounds); i++) {
    await write(t, `Round ${i} (${n}): I look at part ${i} of the work first, then say what I found there and what it means for the parts that are still open.`, beat);
    if (!t.going()) return false;
    const id = `long-${n}-${i}`;
    const command = child && i === 1 ? "space delegate start engineer" : `check part-${i}`;
    t.call(id, command);
    const output = child && i === 1 ? await delegate(beat) : `part ${i} is fine`;
    await Bun.sleep(beat);
    // As the CLIs do: a call's result comes before the words added while it ran.
    t.result(id, command, output);
    t.hear();
    await Bun.sleep(beat);
    if (!t.going()) return false;
  }
  await write(t, [`All parts are checked (${n}).`, ...Array.from({ length: 24 }, (_, i) => `${i + 1}. Closing line ${i + 1} of ${n} says what was found in this part.`)].join("\n"), beat);
  t.hear();
  return t.going();
}

/** Starts a child on this Space with the turn's own token; its answer comes a few beats later. */
async function delegate(beat: number): Promise<string> {
  const r = await fetch(`${process.env.SPACE_API_URL}/api/delegations`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.SPACE_RUN_TOKEN}` },
    body: JSON.stringify({ to: "engineer", brief: `long:1:${beat}` }),
  });
  const body = (await r.json()) as { delegation?: { id: number }; error?: string };
  return body.delegation ? `Delegation #${body.delegation.id} started` : `refused: ${body.error}`;
}
