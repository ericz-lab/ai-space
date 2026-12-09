/**
 * The panel's session search (docs/sessions.md#search), without React: the words the Space looks for
 * (as agents/search.ts reads a query) and a snippet cut into plain and marked pieces, so a hit's words
 * stand out without any HTML from the server.
 */

/** The query's words: quoted phrases whole, the rest split on spaces (agents/search.ts `queryTerms`). */
export function searchWords(q: string): string[] {
  const words: string[] = [];
  for (const m of q.matchAll(/"([^"]*)"|(\S+)/g)) {
    const word = (m[1] ?? m[2] ?? "").trim();
    if (word && !words.includes(word)) words.push(word);
  }
  return words.slice(0, 8);
}

/** `text` in pieces, `hit` where one of `words` stands (case ignored), longest word first where two start together. */
export function markWords(text: string, words: string[]): { text: string; hit: boolean }[] {
  const wanted = words.map((w) => w.toLowerCase()).filter(Boolean).sort((a, b) => b.length - a.length);
  const lower = text.toLowerCase();
  const out: { text: string; hit: boolean }[] = [];
  let plain = "";
  for (let i = 0; i < text.length; ) {
    const word = wanted.find((w) => lower.startsWith(w, i));
    if (!word) {
      plain += text[i];
      i++;
      continue;
    }
    if (plain) out.push({ text: plain, hit: false });
    plain = "";
    out.push({ text: text.slice(i, i + word.length), hit: true });
    i += word.length;
  }
  if (plain) out.push({ text: plain, hit: false });
  return out;
}
