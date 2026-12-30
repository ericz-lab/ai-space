import { expect, test } from "bun:test";
import { type RuntimeCommand, decodeDraft, draftKey, reportKey, sentKey } from "../develop-composer-rules.ts";
import { BoxStore, type Shelf } from "./box-store.ts";

/** A browser's storage with room for so many characters. */
function browser(room = 5_000_000): Shelf & { data: Map<string, string>; used: () => number } {
  const data = new Map<string, string>();
  const used = () => [...data].reduce((n, [k, v]) => n + k.length + v.length, 0);
  return {
    data,
    used,
    get length() { return data.size; },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      if (used() - (data.has(k) ? k.length + data.get(k)!.length : 0) + k.length + v.length > room) throw new Error("QuotaExceededError");
      data.set(k, v);
    },
    removeItem: (k) => void data.delete(k),
  };
}
const list = (name: string, n = 80): RuntimeCommand[] => Array.from({ length: n }, (_, i) => ({ name: `${name}-${i}`, description: "d".repeat(200), argumentHint: "" }));
const image = (chars: number) => ({ name: "a.png", mediaType: "image/png", data: "A".repeat(chars) });

test("sessions with the same commands keep them once, and each its own context", () => {
  const shelf = browser();
  const store = new BoxStore(() => shelf);
  for (let i = 0; i < 1000; i++) store.keepReport(i, { commands: list("claude"), contextTokens: i + 1 });
  expect(shelf.used()).toBeLessThan(150_000);
  // Read by a page opened later.
  const later = new BoxStore(() => shelf);
  expect(later.report(0)).toEqual({ commands: list("claude"), contextTokens: 1 });
  expect(later.report(999)).toEqual({ commands: list("claude"), contextTokens: 1000 });
  expect(later.report("none")).toEqual({ commands: null });
});

test("only the newest lists stay; a session whose list went keeps its context and gets the list with its next turn", () => {
  const shelf = browser();
  const store = new BoxStore(() => shelf);
  for (let i = 0; i < 20; i++) store.keepReport(i, { commands: list(`p${i}`), contextTokens: 5 });
  expect(shelf.used()).toBeLessThan(250_000);
  const later = new BoxStore(() => shelf);
  expect(later.report(19).commands).toEqual(list("p19"));
  expect(later.report(0)).toEqual({ commands: null, contextTokens: 5 });
  later.keepReport(0, { commands: list("p0") });
  expect(later.report(0).commands).toEqual(list("p0"));
});

test("reports of an older version, a list in each, are made small when the page first reads one", () => {
  const shelf = browser();
  for (let i = 0; i < 200; i++) shelf.data.set(reportKey(`c${i}`), JSON.stringify({ commands: list("claude"), contextTokens: 7, contextWindow: 9 }));
  expect(shelf.used()).toBeGreaterThan(4_000_000);
  expect(new BoxStore(() => shelf).report("c3")).toEqual({ commands: list("claude"), contextTokens: 7, contextWindow: 9 });
  expect(shelf.used()).toBeLessThan(60_000);
});

test("a full storage gives the draft the room of what can be read again", () => {
  const shelf = browser(60_000);
  const store = new BoxStore(() => shelf);
  store.keepReport("other", { commands: list("claude"), contextTokens: 7 });
  shelf.data.set("panel", "x".repeat(60_000 - shelf.used() - 5));
  expect(store.keepDraft("a", { text: "words ".repeat(100), images: [], lostImages: 0 })).toBe("all");
  expect(decodeDraft(shelf.getItem(draftKey("a"))).text).toBe("words ".repeat(100));
  expect(shelf.getItem("panel")).not.toBeNull();
});

test("a draft with no room for its pictures keeps its words and counts them; then nothing is kept, and that is said", () => {
  const shelf = browser(5000);
  const store = new BoxStore(() => shelf);
  expect(store.keepDraft("a", { text: "hi", images: [image(9000), image(10)], lostImages: 1 })).toBe("words");
  expect(decodeDraft(shelf.getItem(draftKey("a")))).toEqual({ text: "hi", images: [], lostImages: 3 });
  // What was sent from other sessions goes before the words do; this session's own stays.
  shelf.data.set(sentKey("a"), "[]");
  shelf.data.set(sentKey("b"), JSON.stringify(["y".repeat(4500)]));
  expect(store.keepDraft("a", { text: "z".repeat(3000), images: [], lostImages: 0 })).toBe("words");
  expect([shelf.data.has(sentKey("a")), shelf.data.has(sentKey("b"))]).toEqual([true, false]);
  expect(store.keepDraft("a", { text: "z".repeat(6000), images: [], lostImages: 0 })).toBe("nothing");
  expect(store.keepDraft("a", { text: "", images: [], lostImages: 0 })).toBe("all");
  expect(shelf.getItem(draftKey("a"))).toBeNull();
});

test("a browser that refuses storage keeps nothing and says so", () => {
  const store = new BoxStore(() => { throw new Error("blocked"); });
  expect(store.keepDraft("a", { text: "hi", images: [], lostImages: 0 })).toBe("nothing");
  expect(store.report("a")).toEqual({ commands: null });
});
