import { expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CommentView } from "../../space/worktrees/comments.ts";
import type { DiffFile, WorktreeDiff } from "../../space/worktrees/diff.ts";
import type { WorktreeView } from "../../space/worktrees/service.ts";
import { placeComments, rangeOf, selected, splitPath, tap } from "../changes-rules.ts";
import { LangContext } from "../i18n.ts";
import { ChangesView } from "./OrdersChanges.tsx";

/** The Changes view's rules, and its static render in both languages (docs/worktrees.md#in-the-panel-1). */

const file: DiffFile = {
  path: "src/app.ts",
  status: "modified",
  untracked: false,
  binary: false,
  additions: 2,
  deletions: 1,
  hunks: [
    {
      header: "@@ -3,4 +3,5 @@ fn",
      oldStart: 3,
      oldLines: 4,
      newStart: 3,
      newLines: 5,
      lines: [
        { kind: "context", old: 3, new: 3, text: "a" },
        { kind: "del", old: 4, new: null, text: "b" },
        { kind: "add", old: null, new: 4, text: "B" },
        { kind: "add", old: null, new: 5, text: "C" },
        { kind: "context", old: 5, new: 6, text: "d" },
      ],
    },
  ],
};

const comment = (over: Partial<CommentView>): CommentView => ({ id: 1, worktreeId: 4, path: "src/app.ts", oldPath: null, side: "new", startLine: 4, endLine: 5, body: "Name it better", hunk: "", state: "draft", orderId: null, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z", sentAt: null, ...over });

test("a tap starts a selection; a second in the same hunk stretches it; another file starts anew", () => {
  const a = tap(null, { path: "src/app.ts", hunk: 0, index: 2 });
  expect(a).toEqual({ path: "src/app.ts", hunk: 0, anchor: 2, end: 2 });
  const b = tap(a, { path: "src/app.ts", hunk: 0, index: 0 });
  expect(b).toEqual({ path: "src/app.ts", hunk: 0, anchor: 2, end: 0 });
  expect([0, 1, 2, 3].map((i) => selected(b, "src/app.ts", 0, i))).toEqual([true, true, true, false]);
  expect(tap(b, { path: "x.ts", hunk: 0, index: 1 })).toEqual({ path: "x.ts", hunk: 0, anchor: 1, end: 1 });
});

test("the range sent: removed lines alone are the old side; with an added or unchanged line, the new side", () => {
  expect(rangeOf(file, { path: "src/app.ts", hunk: 0, anchor: 1, end: 1 })).toMatchObject({ side: "old", start: 4, end: 4 });
  expect(rangeOf(file, { path: "src/app.ts", hunk: 0, anchor: 1, end: 3 })).toMatchObject({ side: "new", start: 4, end: 5 });
  expect(rangeOf(file, { path: "src/app.ts", hunk: 0, anchor: 4, end: 0 })).toMatchObject({ side: "new", start: 3, end: 6, from: 0, to: 4 });
  expect(rangeOf(file, { path: "src/app.ts", hunk: 3, anchor: 0, end: 0 })).toBeUndefined();
});

test("a comment is drawn under the line its range ends on, or among those no longer in the diff", () => {
  const { at, elsewhere } = placeComments(file, [comment({}), comment({ id: 2, side: "old", startLine: 4, endLine: 4 }), comment({ id: 3, startLine: 40, endLine: 41 }), comment({ id: 4, path: "other.ts" })]);
  expect(at.get("0:3")?.map((c) => c.id)).toEqual([1]);
  expect(at.get("0:1")?.map((c) => c.id)).toEqual([2]);
  expect(elsewhere.map((c) => c.id)).toEqual([3]);
  expect(splitPath("src/web/Orders.tsx")).toEqual({ dir: "src/web/", name: "Orders.tsx" });
  expect(splitPath("README.md")).toEqual({ dir: "", name: "README.md" });
});

test("the view: files, both line numbers, comments with their state, Send with the drafts counted; in English and Chinese", () => {
  const worktree: WorktreeView = { id: 4, repo: "/ws/app-src/notes", repoName: "notes", path: "/ws/app-src/notes-fix", branch: "fix", baseRef: "origin/main", baseSha: "0123456789abcdef", topicId: 7, delegationId: null, agent: null, createdAt: "2026-12-01T10:00:00Z", removedAt: null };
  const diff: WorktreeDiff = {
    worktree: 4,
    source: "worktree",
    base: { ref: "origin/main", sha: "0123456789abcdef" },
    head: "89ab",
    files: [file, { path: "logo.png", status: "added", untracked: true, binary: true, additions: null, deletions: null, omitted: "binary", hunks: [] }],
    totals: { files: 2, additions: 2, deletions: 1 },
    more: 0,
    limits: { files: 500, fileLines: 3000, fileBytes: 262144, totalBytes: 2097152 },
  };
  const comments = [comment({}), comment({ id: 2, side: "old", startLine: 4, endLine: 4, state: "sent", orderId: 12, body: "Keep b" })];
  const render = (lang: "en" | "zh") => renderToStaticMarkup(h(LangContext.Provider, { value: lang }, h(ChangesView, { worktree, onClose: () => {}, initial: { diff, comments } })));
  const en = render("en");
  expect(en).toContain("Changes · notes");
  expect(en).toContain("fix against origin/main at 0123456");
  expect(en).toContain("Send to agent (1)");
  expect(en).toContain("Binary file, not shown.");
  expect(en).toContain("Sent · order #12");
  expect(en).toContain(">Draft<");
  expect(en).toContain("Lines 4–5");
  expect(en).toContain("Removed line 4");
  expect(en).toContain('aria-label="Comment on line 4"');
  expect(en.match(/class="chg-row /g)).toHaveLength(5);
  const zh = render("zh");
  expect(zh).toContain("发给智能体（1）");
  expect(zh).toContain("已发送 · 口谕 #12");
  expect(zh).toContain("二进制文件，不显示。");
});
