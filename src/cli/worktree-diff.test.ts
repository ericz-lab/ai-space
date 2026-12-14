import { describe, expect, test } from "bun:test";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space worktree diff` (docs/worktrees.md#changes): the route's diff printed as a patch, or the files only. */

const env = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_URL: "http://127.0.0.1:8711", SPACE_RUN_TOKEN: "srt_turn" };
const diff = {
  worktree: 4,
  source: "worktree",
  base: { ref: "origin/main", sha: "0123456789abcdef0123456789abcdef01234567" },
  head: "89abcdef0123456789abcdef0123456789abcdef",
  files: [
    { path: "app.ts", status: "modified", untracked: false, binary: false, additions: 1, deletions: 1, hunks: [{ header: "@@ -4,3 +4,3 @@ fn", oldStart: 4, oldLines: 3, newStart: 4, newLines: 3, lines: [{ kind: "context", old: 4, new: 4, text: "a" }, { kind: "del", old: 5, new: null, text: "b" }, { kind: "add", old: null, new: 5, text: "B", noEol: true }] }] },
    { path: "logo.png", status: "added", untracked: true, binary: true, additions: null, deletions: null, omitted: "binary", hunks: [] },
    { path: "new.md", oldPath: "old.md", status: "renamed", untracked: false, binary: false, additions: 0, deletions: 0, hunks: [] },
    { path: "big.txt", status: "modified", untracked: false, binary: false, additions: 3000, deletions: 20, omitted: "large", hunks: [] },
  ],
  totals: { files: 4, additions: 3001, deletions: 21 },
  more: 0,
  limits: { files: 500, fileLines: 3000, fileBytes: 262144, totalBytes: 2097152 },
};

describe("space worktree diff", () => {
  test("prints the files, then each file's hunks as a patch, with the run token", async () => {
    const r = await runCli(["worktree", "diff", "#4"], (t) => t.scripted.reply({ status: 200, body: { ok: true, diff } }), { env });
    expect(r.code).toBe(EXIT.ok);
    expect(r.calls[0]).toMatchObject({ method: "GET", url: "http://127.0.0.1:8711/api/worktrees/4/diff", headers: { authorization: "Bearer srt_turn" } });
    expect(r.out).toEqual([
      "Worktree #4 against origin/main at 0123456: 4 files, +3001 -21",
      "M app.ts +1 -1",
      "A logo.png (untracked; binary, not shown)",
      "R old.md -> new.md +0 -0",
      "M big.txt +3000 -20 (3020 lines changed, more than the 3000 shown)",
      "",
      "diff --git a/app.ts b/app.ts",
      "--- a/app.ts",
      "+++ b/app.ts",
      "@@ -4,3 +4,3 @@ fn",
      " a",
      "-b",
      "+B",
      "\\ No newline at end of file",
    ]);
  });

  test("--stat lists the files only; --path asks for those; a removed worktree says it shows the branch", async () => {
    const r = await runCli(["worktree", "diff", "4", "--stat", "--path", "app.ts", "--path", "new.md"], (t) => t.scripted.reply({ status: 200, body: { ok: true, diff: { ...diff, source: "branch", files: diff.files.slice(0, 1), totals: { files: 1, additions: 1, deletions: 1 } } } }), { env });
    expect(r.calls[0]!.url).toBe("http://127.0.0.1:8711/api/worktrees/4/diff?path=app.ts&path=new.md");
    expect(r.out).toEqual(["Worktree #4 against origin/main at 0123456: 1 file, +1 -1", "Its directory is gone: the branch's commits only.", "M app.ts +1 -1"]);
  });

  test("a bad id is a usage error; the server's refusal is printed", async () => {
    expect((await runCli(["worktree", "diff", "x"], () => {}, { env })).code).toBe(EXIT.usage);
    const r = await runCli(["worktree", "diff", "9"], (t) => t.scripted.reply({ status: 409, body: { ok: false, error: "worktree #9's directory and its branch b are both gone: there is no diff to show", reason: "gone" } }), { env });
    expect(r.code).not.toBe(EXIT.ok);
    expect(r.err.join("\n")).toContain("both gone");
  });
});
