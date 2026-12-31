import { describe, expect, test } from "bun:test";
import { renderMarkdown } from "../../../../space/pages/kinds/docs/markdown.ts";
import { chipOf, findWords, locate, nthAt, similarity, type TabModel, wholeWords } from "./anchors.ts";

const tab = (id: string, md: string, file = `${id}.md`): TabModel => ({ id, title: id.toUpperCase(), file, blocks: renderMarkdown(md, { tab: id }).blocks });
const V1 = ["## Goals", "", "Cut the weekly rota time to thirty minutes.", "", "Stop conflicts before publishing.", "", "## Risks", "", "| Risk | Owner |", "|---|---|", "| Missing data | Lin |"].join("\n");

describe("doc anchors", () => {
  const v1 = [tab("plan", V1), tab("notes", "Plain notes.")];
  const pick = (addr: string, opts: { quote?: string; nth?: number } = {}) => chipOf(v1[0]!, v1[0]!.blocks.find((b) => b.addr === addr)!, opts);

  test("a chip: key, label, detail and data", () => {
    const c = pick("goals/p1");
    expect(c).toMatchObject({ kind: "item", part: "plan", partTitle: "PLAN", path: "/plan.md", key: "plan:goals/p1", label: "“Cut the weekly rota time to thirty minu…”" });
    expect(c.detail).toContain('Tab "PLAN" (file plan.md), under "Goals".');
    expect(c.data).toMatchObject({ tab: "plan", addr: "goals/p1", type: "paragraph", path: ["Goals"] });
    const cell = pick("risks/t1.r1c2");
    expect(cell.label).toBe("Owner · “Lin”");
    expect(cell.detail).toContain('The table cell in row 1 ("Missing data"), column "Owner": "Lin"');
    expect(JSON.stringify(chipOf(v1[0]!, { ...v1[0]!.blocks[1]!, text: "x".repeat(5000), path: ["y".repeat(500)] }).data).length).toBeLessThan(2000);
  });

  test("the same version finds every anchor at its key", () => {
    for (const b of v1[0]!.blocks) expect(locate(v1, chipOf(v1[0]!, b))).toEqual({ tab: "plan", addr: b.addr, quote: false });
    expect(locate(v1, pick("goals/p2", { quote: "conflicts" }))).toEqual({ tab: "plan", addr: "goals/p2", quote: true });
  });

  test("a block that moved is found by its text; one removed is gone", () => {
    const moved = [tab("plan", V1.replace("## Goals\n\n", "## Goals\n\nA new first paragraph.\n\n").replace("## Goals", "## Aims"))];
    // Heading renamed and a paragraph inserted: the old key `goals/p1` no longer exists.
    expect(locate(moved, pick("goals/p1"))).toEqual({ tab: "plan", addr: "aims/p2", quote: false });
    expect(locate(moved, pick("goals", {}))).toBeNull();
    const removed = [tab("plan", V1.replace("Stop conflicts before publishing.\n\n", ""))];
    expect(locate(removed, pick("goals/p2"))).toBeNull();
    expect(locate(removed, pick("goals/p2", { quote: "conflicts" }))).toBeNull();
  });

  test("words longer than a quote may be are found again, and where they stand", () => {
    const text = "one two three four five ".repeat(30).trim();
    const tabs = [{ ...v1[0]!, blocks: [{ ...v1[0]!.blocks.find((b) => b.type === "paragraph")!, text }] }];
    const chip = chipOf(tabs[0]!, tabs[0]!.blocks[0]!, { quote: text.slice(0, 350) });
    expect(locate(tabs, chip)?.quote).toBe(true);
    expect(findWords(text, wholeWords(chip.quote!))).toEqual([0, 299]);
  });

  test("an edited block keeps its comments; a quote falls back to its block", () => {
    const edited = [tab("plan", V1.replace("thirty minutes", "thirty minutes or less"))];
    expect(locate(edited, pick("goals/p1"))).toEqual({ tab: "plan", addr: "goals/p1", quote: false });
    expect(locate(edited, pick("goals/p1", { quote: "weekly rota" }))).toEqual({ tab: "plan", addr: "goals/p1", quote: true });
    const reworded = [tab("plan", V1.replace("Cut the weekly rota time to thirty minutes.", "Cut the weekly rota time to half an hour."))];
    expect(locate(reworded, pick("goals/p1", { quote: "thirty minutes" }))).toEqual({ tab: "plan", addr: "goals/p1", quote: false });
  });

  test("a block moved to another tab is found there; a tab removed takes its blocks along", () => {
    const split = [tab("plan", "## Goals\n\nSomething else."), tab("risks", "## Risks\n\nStop conflicts before publishing.")];
    expect(locate(split, pick("goals/p2"))).toEqual({ tab: "risks", addr: "risks/p1", quote: false });
    expect(locate([tab("notes", "Plain notes.")], pick("goals/p1"))).toBeNull();
  });

  test("repeated words: the nearest same text, and the n-th occurrence", () => {
    const rows = [tab("t", "| A |\n|---|\n| — |\n| — |\n| — |")];
    const c = chipOf(rows[0]!, rows[0]!.blocks.find((b) => b.addr === "top/t1.r3c1")!);
    expect(locate(rows, c)?.addr).toBe("top/t1.r3c1");
    expect(nthAt("a b a b a", "a", 4)).toBe(1);
    expect(nthAt("a b a b a", "a", 0)).toBe(0);
    expect(findWords("one two\n  one two", "one two", 1)).toEqual([10, 17]);
    expect(findWords("中文  文本", "中文 文本")).toEqual([0, 6]);
    expect(findWords("abc", "zzz")).toBeNull();
    expect(similarity("排班方案初稿", "排班方案的初稿")).toBeGreaterThan(0.6);
  });

  test("anchors of other kinds are not on a document", () => {
    expect(locate(v1, { kind: "element", path: "/", selector: "h1" })).toBeNull();
  });
});
