/**
 * The page's first requests, made by index.html's own script while this one is still on its way
 * (docs/panel.md#the-first-requests): the session, the interface, the conversations, and the transcript
 * of the conversation the address names. Without that they would start one after another, each a round
 * trip after the script came. What asks for one of them here gets the answer that is on its way.
 */

/** One request of index.html's. */
type Early = {
  /** When it was made. */
  at: number;
  answer: Promise<Response>;
  leave: () => void;
};

declare global {
  interface Window {
    __early?: Record<string, Early>;
  }
}

/** Nothing asked for it by now: the person signed in late, or the address changed. Its answer would hold a connection. */
const UNASKED_MS = 60_000;

const held = () => (typeof window === "undefined" ? undefined : window.__early);
if (held()) {
  setTimeout(() => {
    for (const path of Object.keys(held()!)) take(path)!.leave();
  }, UNASKED_MS);
}

function take(path: string): Early | undefined {
  const all = held(), one = all?.[path];
  if (one) delete all[path];
  return one;
}

/** When index.html asked for `path`, while nobody has taken the answer. */
export const askedEarly = (path: string): number | undefined => held()?.[path]?.at;

/** `fetch`, with the answer that index.html asked for where it did. Once: the next is a new one, and so is the one after a refusal (nobody was signed in yet). */
export async function fetchEarly(path: string, init?: RequestInit): Promise<Response> {
  const early = take(path);
  if (!early) return fetch(path, init);
  const signal = init?.signal;
  if (signal?.aborted) early.leave();
  signal?.addEventListener("abort", early.leave);
  try {
    const r = await early.answer;
    if (r.ok) return r;
    void r.body?.cancel().catch(() => {});
  } catch (e) {
    if (signal?.aborted) throw e;
  }
  return fetch(path, init);
}
