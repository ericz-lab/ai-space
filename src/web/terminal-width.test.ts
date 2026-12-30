import { expect, test } from "bun:test";
import { cellWidths } from "./terminal-width.ts";

/** The cells xterm gives a text: its own sum over `charProperties` (UnicodeService.getStringCellWidth). */
const cells = (text: string) => {
  let sum = 0;
  let before = 0;
  for (const ch of text) {
    const now = cellWidths.charProperties(ch.codePointAt(0)!, before);
    sum += ((now >> 1) & 3) - (now & 1 ? (before >> 1) & 3 : 0);
    before = now;
  }
  return sum;
};

test("a text takes the cells the agents' CLIs count for it", () => {
  for (const s of ["✅ ok", "🚀", "🫨", "⚠️ careful", "⚠", "❤️", "1️⃣2", "中文 mixed 한국어", "👨‍👩‍👧|", "👍🏽|", "🇨🇳🇯🇵|", "e\u0301", "│ ● ✻ ⏺ → … │", "ｆｕｌｌ", "plain 123 # *", "🏴󠁧󠁢󠁥󠁮󠁧󠁿"]) expect([s, cells(s)]).toEqual([s, Bun.stringWidth(s)]);
});

test("every character that Bun counts as two cells is two here, and no other", () => {
  const differs: string[] = [];
  for (let cp = 0x20; cp <= 0x3ffff; cp++) {
    if (cp === 0x20e3) continue; // the keycap's frame, which stands on a digit
    const ch = String.fromCodePoint(cp);
    if (/[\p{Cs}\p{Cn}]/u.test(ch)) continue; // half a pair, or no character yet
    if ((cellWidths.wcwidth(cp) === 2) !== (Bun.stringWidth(ch) === 2)) differs.push(cp.toString(16));
  }
  expect(differs).toEqual([]);
});
