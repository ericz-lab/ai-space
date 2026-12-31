import { expect, test } from "bun:test";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedOutside, Reminders } from "./reminders.ts";
import type { FileMemory, Todo } from "./types.ts";

const open: Todo[] = [{ content: "a", activeForm: "a", status: "completed" }, { content: "b", activeForm: "b", status: "in_progress" }];
const quiet = { mode: "default" as const, todos: [] };

test("says nothing when there is nothing to say", () => {
  const r = new Reminders({ day: "2026-12-30 (Wednesday)" });
  r.turn();
  for (let i = 0; i < 40; i++) expect(r.next({ ...quiet, used: 0.3, day: "2026-12-30 (Wednesday)" })).toEqual([]);
});

test("a step list that stands still is asked about, now and then", () => {
  const r = new Reminders();
  const said = Array.from({ length: 25 }, () => r.next({ mode: "default", todos: open }).length);
  expect(said.map((n, i) => (n ? i : -1)).filter((i) => i >= 0)).toEqual([8, 16, 24]);
  const moved = new Reminders();
  for (let i = 0; i < 30; i++) expect(moved.next({ mode: "default", todos: [{ ...open[1]!, content: `step ${Math.floor(i / 5)}` }] })).toEqual([]);
  const done = new Reminders();
  for (let i = 0; i < 30; i++) expect(done.next({ mode: "default", todos: [open[0]!] })).toEqual([]);
});

test("files written past the list are told soon, then less often", () => {
  const steps: Todo[] = [...open, { content: "c", activeForm: "c", status: "pending" }];
  const r = new Reminders();
  const next = (writes: number, todos = steps) => r.next({ mode: "default", todos, writes });
  expect(next(4)).toEqual([]); // the list was written in the same answer
  expect(next(2)).toEqual([]);
  const [said] = next(1);
  expect(said).toContain("You changed files 3 times");
  expect(said).toContain('"b" is in progress');
  expect(next(3)).toHaveLength(1);
  expect(next(5)).toEqual([]);
  expect(next(1)).toHaveLength(1);
  expect(next(11)).toEqual([]);
  const moved: Todo[] = [open[0]!, { ...open[1]!, status: "completed" }, { ...steps[2]!, status: "in_progress" }, steps[2]!];
  expect(next(9, moved)).toEqual([]);
  expect(next(3, moved)).toHaveLength(1);
  // One step left, or none: nothing to move on to.
  const last = new Reminders();
  for (let i = 0; i < 5; i++) expect(last.next({ mode: "default", todos: open, writes: 5 })).toEqual([]);
});

test("plan mode: whole at its start, a line per turn, its end", () => {
  const r = new Reminders();
  r.turn();
  expect(r.next({ mode: "plan", todos: [] })[0]).toContain("call ExitPlanMode with it");
  expect(r.next({ mode: "plan", todos: [] })).toEqual([]);
  r.turn();
  expect(r.next({ mode: "plan", todos: [] })[0]).toStartWith("Plan mode is still on");
  expect(r.next(quiet)).toEqual(["Plan mode is off. You may change files now."]);
  expect(r.next(quiet)).toEqual([]);
  expect(new Reminders({ person: false }).next({ mode: "plan", todos: [] })[0]).not.toContain("ExitPlanMode");
  r.next({ mode: "plan", todos: [] });
  r.compacted();
  expect(r.next({ mode: "plan", todos: [] })[0]).toContain("Change nothing");
});

test("changed files, the limit and the date are each told once", () => {
  const r = new Reminders({ day: "2026-12-30 (Wednesday)" });
  const changed = [{ path: "/x/a.ts", mtimeMs: 1 }];
  expect(r.next({ ...quiet, changed })[0]).toContain("- /x/a.ts");
  expect(r.next({ ...quiet, changed })).toEqual([]);
  expect(r.next({ ...quiet, changed: [{ path: "/x/a.ts", mtimeMs: 2 }] })).toHaveLength(1);
  expect(r.next({ ...quiet, used: 0.84 })).toEqual([]);
  expect(r.next({ ...quiet, used: 0.86 })[0]).toContain("86%");
  expect(r.next({ ...quiet, used: 0.9 })).toEqual([]);
  // Too late to say it: the summary comes before the next answer.
  expect(new Reminders().next({ ...quiet, used: 1.1 })).toEqual([]);
  expect(r.next({ ...quiet, day: "2026-12-31 (Thursday)" })).toEqual(["The date has changed: it is 2026-12-31 (Thursday) now."]);
  expect(r.next({ ...quiet, day: "2026-12-31 (Thursday)" })).toEqual([]);
});

test("an end with open steps is questioned once a turn, not when the person was asked something", () => {
  const r = new Reminders();
  const wrote = (todos: Todo[]) => {
    r.turn();
    r.next(quiet);
    r.next({ mode: "default", todos });
  };
  wrote(open);
  expect(r.unfinished([open[0]!], "Done.", "default")).toBeUndefined();
  expect(r.unfinished(open, "Which one do you want?", "default")).toBeUndefined();
  expect(r.unfinished(open, "要继续吗？", "default")).toBeUndefined();
  expect(r.unfinished(open, "Pick.\n[[choices: A | B]]", "default")).toBeUndefined();
  expect(r.unfinished(open, "Done.", "plan")).toBeUndefined();
  expect(r.unfinished(open, "Done.", "default")).toContain("- [in_progress] b");
  expect(r.unfinished(open, "Done.", "default")).toBeUndefined();
  wrote([open[1]!]);
  expect(r.unfinished([open[1]!], "Done.", "default")).toBeDefined();
});

test("steps of an earlier turn are not this turn's to finish", () => {
  // The first list it sees is one that was there: of the turn before, stopped or not, or of a conversation resumed.
  const r = new Reminders();
  r.turn();
  r.next({ mode: "default", todos: open });
  r.next({ mode: "default", todos: open, writes: 1 });
  expect(r.unfinished(open, "It is a kind of JOIN.", "default")).toBeUndefined();
  r.next({ mode: "default", todos: [open[1]!] });
  expect(r.unfinished([open[1]!], "Done.", "default")).toContain("open steps");
});

test("which seen files are not as they were", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-reminders-"));
  try {
    const at = (name: string) => join(dir, name);
    for (const name of ["same", "other", "unseen"]) {
      await Bun.write(at(name), name);
      await utimes(at(name), 1_000, 1_000);
    }
    const files: FileMemory = { saw: () => {}, seen: (p) => (p === at("unseen") ? undefined : { mtimeMs: p === at("other") ? 5 : 1_000_000, partial: false }) };
    expect(await changedOutside(files, [at("same"), at("other"), at("other"), at("unseen"), at("gone")])).toEqual([{ path: at("other"), mtimeMs: 1_000_000 }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
