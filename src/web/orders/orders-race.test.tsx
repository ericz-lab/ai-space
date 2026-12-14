import { expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { RaceView, RacerView } from "../../space/agents/race-view.ts";
import { DelegationResult } from "../ChatWork.tsx";
import { LangContext } from "../i18n.ts";
import { RaceBlock } from "./OrdersRace.tsx";
import { canPick, compareFiles, racerGlyph, racerStat } from "./race-rules.ts";

/** A race's block on a topic (docs/orders.md#race): its rules, and its static render in both languages. */

const racer = (lane: number, over: Partial<RacerView> = {}): RacerView => ({
  lane,
  model: lane === 1 ? "claude/advanced" : "codex/advanced",
  delegation: { id: 10 + lane, label: `Delegation #${10 + lane}`, state: "done", runId: null, session: null, asking: [], permission: "edit" },
  report: "done",
  worktreeName: `race-2-${lane}`,
  worktrees: [],
  ...over,
});
const tree = (id: number, paths: { path: string; additions: number | null; deletions: number | null }[]) => ({
  id,
  repoName: "notes",
  path: `/ws/app-src/notes-race-2-${id}`,
  branch: `race-2-${id}`,
  baseRef: "origin/main",
  removed: false,
  stat: { files: paths.length, additions: paths.reduce((a, p) => a + (p.additions ?? 0), 0), deletions: paths.reduce((a, p) => a + (p.deletions ?? 0), 0), more: 0, paths: paths.map((p) => ({ ...p, status: "modified" })) },
});
const race: RaceView = {
  id: 2,
  label: "Race #2",
  from: { agent: "space/director", session: "s" },
  topicId: 1,
  to: { agent: "space/engineer", role: "engineer", title: "Engineer" },
  models: ["claude/advanced", "codex/advanced"],
  state: "ended",
  brief: "Goal: save works",
  createdAt: "2026-12-09T10:00:00Z",
  endedAt: "2026-12-09T10:20:00Z",
  stoppedBy: null,
  delivered: "turn",
  picked: null,
  racers: [
    racer(1, { worktrees: [tree(1, [{ path: "src/save.ts", additions: 4, deletions: 1 }, { path: "README.md", additions: 1, deletions: 0 }])] }),
    racer(2, { worktrees: [tree(2, [{ path: "src/save.ts", additions: 9, deletions: 2 }, { path: "logo.png", additions: null, deletions: null }])] }),
  ],
};

test("an ended racer is neutral, not green; failed and waiting stand out", () => {
  expect(racerGlyph("done")).toBe("idle");
  expect(racerGlyph("running")).toBe("working");
  expect(racerGlyph("waiting")).toBe("needs");
  expect(racerGlyph("error")).toBe("failed");
});

test("a pick waits for every racer to end", () => {
  expect(canPick(race)).toBe(true);
  expect(canPick({ ...race, state: "running" })).toBe(false);
  expect(canPick({ ...race, state: "stopped", racers: [racer(1, { delegation: { ...racer(1).delegation, state: "waiting" } })] })).toBe(false);
});

test("the files side by side: those every racer touched first, then by path, a cell per racer", () => {
  const rows = compareFiles(race.racers);
  expect(rows.map((r) => [r.path, r.all, r.cells.map((c) => (c ? c.additions : "-"))])).toEqual([
    ["src/save.ts", true, [4, 9]],
    ["logo.png", false, ["-", null]],
    ["README.md", false, [1, "-"]],
  ]);
  expect(racerStat(race.racers[0]!)).toEqual({ files: 2, additions: 5, deletions: 1 });
  expect(racerStat(racer(3))).toBeNull();
});

test("the block in both languages: a row per racer, Changes and Pick, the comparison", () => {
  const render = (lang: "en" | "zh", r: RaceView) => renderToStaticMarkup(h(LangContext.Provider, { value: lang }, h(RaceBlock, { race: r, onChanged: () => {}, open: true })));
  const en = render("en", race);
  expect(en).toContain("Race #2");
  expect(en).toContain("Engineer on 2 models");
  expect(en).toContain("claude/advanced");
  expect(en).toContain("race-2-1");
  expect(en).toContain("2 files");
  expect(en.match(/>Changes</g)).toHaveLength(2);
  expect(en.match(/>Pick</g)).toHaveLength(2);
  expect(en).toContain("Compare files");
  expect(en).toContain('aria-label="not changed"');
  const zh = render("zh", { ...race, picked: { delegation: 12, by: "person", at: "2026-12-09T10:30:00Z" } });
  expect(zh).toContain("赛跑 #2");
  expect(zh).toContain("由你选定");
  expect(zh).toContain("胜者");
  expect(zh).not.toContain(">选它<");
  expect(zh).toContain("其他选手的工作树会保留");
  const running = render("en", { ...race, state: "running", racers: [racer(1, { delegation: { ...racer(1).delegation, state: "running" } }), racer(2)] });
  expect(running).toContain("The winner can be picked once every racer has ended.");
  expect(running).toContain("no worktree yet");
  expect(running).not.toContain(">Pick<");
});

test("a race's one message folds in the conversation like a delegation's result", () => {
  const html = renderToStaticMarkup(h(LangContext.Provider, { value: "en" }, h(DelegationResult, { text: "〔Race #2 · engineer · ended〕\nRace #2 to Engineer ended" })));
  expect(html).toContain("Results of race #2 · engineer");
  expect(html).toContain("Ended");
});
