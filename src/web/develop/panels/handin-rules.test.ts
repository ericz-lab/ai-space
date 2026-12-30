import { expect, test } from "bun:test";
import { type InGit, canPropose, canPush, nextStep, stillNews, tickedIn, whyKey } from "./handin-rules.ts";

const file = (path: string) => ({ path, status: "modified" as const, untracked: false, stamp: "1" });
const view = (o: Partial<InGit> = {}): InGit => ({
  git: true, branch: "work", head: "a".repeat(40), files: [], more: 0, blocked: null,
  remote: { name: "origin", url: "", pushed: "a".repeat(40), ahead: 0, behind: 0, isDefault: false },
  propose: { base: "main", bases: ["main"], commits: 1, title: "", body: "" }, pr: null, canDraft: false, op: null, ...o,
});
const remote = view().remote!;

test("every file is ticked at first; one that appears later is not", () => {
  const first = tickedIn([file("a"), file("b")], null);
  expect([...first]).toEqual(["a", "b"]);
  first.delete("a");
  expect([...tickedIn([file("a"), file("b"), file("written meanwhile")], first)]).toEqual(["b"]);
  expect([...tickedIn([file("a")], first)]).toEqual([]);
});

test("commit, then push, then the pull request; nothing on a detached HEAD", () => {
  expect(nextStep(view({ files: [file("a")], remote: { ...remote, ahead: 1 } }))).toBe("commit");
  expect(nextStep(view({ remote: { ...remote, ahead: 1 } }))).toBe("push");
  expect(nextStep(view({ remote: { ...remote, pushed: null } }))).toBe("push");
  expect(nextStep(view())).toBe("pr");
  expect(nextStep(view({ pr: { number: 1, url: "", state: "draft" } }))).toBeNull();
  expect(nextStep(view({ pr: { number: 1, url: "", state: "merged" } }))).toBe("pr");
  expect(nextStep(view({ branch: null, files: [file("a")] }))).toBeNull();
});

test("no push without a remote or a commit; no pull request from the default branch or without commits", () => {
  expect(canPush(view({ remote: null }))).toBe(false);
  expect(canPush(view({ head: null, remote: { ...remote, pushed: null } }))).toBe(false);
  expect(canPropose(view({ remote: { ...remote, isDefault: true } }))).toBe(false);
  expect(canPropose(view({ propose: { ...view().propose, commits: 0 } }))).toBe(false);
});

test("an outcome is news for an hour; an unknown reason has no words of its own", () => {
  const op = { id: 1, kind: "push" as const, branch: "work", state: "done" as const, startedAt: "2026-12-29T10:00:00.000Z", endedAt: "2026-12-29T10:00:00.000Z", reason: null, error: null, output: "" };
  expect(stillNews(op, Date.parse("2026-12-29T10:30:00.000Z"))).toBe(true);
  expect(stillNews(op, Date.parse("2026-12-29T12:00:00.000Z"))).toBe(false);
  expect(stillNews({ ...op, state: "running", endedAt: null }, Date.parse("2026-12-29T12:00:00.000Z"))).toBe(true);
  expect(whyKey("hook")).toBe("develop.h.why.hook");
  expect(whyKey("error")).toBeUndefined();
});
