import { expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Lang, LangContext } from "../i18n.ts";
import { Keeps, MissedNote, PlanView, placeMissed } from "./DevelopRewind.tsx";
import type { RewindPreview } from "./develop-rewind-api.ts";

const file = (path: string, action: "change" | "remove" | "restore") => ({ path, action, additions: 1, deletions: 0, binary: false });
const preview = { conversation: { ok: false }, plan: { leftOut: [], staged: [], commitsAfter: 0, prefix: "", counts: { change: 2, remove: 1, restore: 1 }, files: [file("a.ts", "change"), file("b.ts", "change"), file("new.ts", "remove"), file("gone.ts", "restore")] } } as unknown as RewindPreview;

test("the rewind's counts are words, in both languages", () => {
  const counts = (lang: Lang) => [...renderToStaticMarkup(h(LangContext.Provider, { value: lang }, h(PlanView, { preview }))).matchAll(/develop-rw-count \w+">([^<]*)</g)].map((m) => m[1]);
  expect(counts("en")).toEqual(["2 to change", "1 to remove", "1 to restore"]);
  expect(counts("zh")).toEqual(["改回 2 个", "删除 1 个", "恢复 1 个"]);
});

test("files too large for a snapshot are named before the rewind, those that will not come back apart", () => {
  const large = { ...preview, plan: { ...preview.plan, counts: { change: 0, remove: 0, restore: 0 }, files: [], leftOut: [{ path: "run.txt", gone: false }, { path: "old.mp4", gone: true }] } } as unknown as RewindPreview;
  const page = renderToStaticMarkup(h(LangContext.Provider, { value: "en" }, h(PlanView, { preview: large }), h(Keeps, { preview: large, what: "files" })));
  expect(page).toContain("The files the snapshot holds are already as they were");
  expect(page).toContain("stay as they are now (1): run.txt.");
  expect(page).toContain("do not come back (1): old.mp4.");
  expect(renderToStaticMarkup(h(LangContext.Provider, { value: "en" }, h(Keeps, { preview, what: "files" })))).not.toContain("20 MB");
});

test("a turn without a snapshot is said at that turn, the one that runs at the end", () => {
  const turns = [{ id: "a", startedAt: 100 }, { id: "b", startedAt: 200 }];
  const at = (n: number, runId: string) => ({ runId, at: n, why: "late" as const });
  expect([...placeMissed(turns, [at(300, "r3"), at(190, "r2")])].map(([k, m]) => [k, m.runId])).toEqual([["end", "r3"], ["b", "r2"]]);
  expect(placeMissed(turns, undefined).size).toBe(0);
  // A rewind of the conversation at 150 took r1's turn away: b is another one. A rewind after b (or an undone one, b being back) keeps it.
  const conversation = { sid: "s", forkSid: null, forkAt: null };
  expect(placeMissed(turns, [at(120, "r1")], [{ at: 150, conversation }]).size).toBe(0);
  expect(placeMissed(turns, [at(300, "r3")], [{ at: 350, conversation }]).size).toBe(0);
  for (const r of [{ at: 250, conversation }, { at: 150, conversation: null }]) expect([...placeMissed(turns, [at(120, "r1")], [r]).keys()]).toEqual(["b"]);
  expect(renderToStaticMarkup(h(LangContext.Provider, { value: "en" }, h(MissedNote, { missed: at(1, "r") })))).toContain("took too long");
});
