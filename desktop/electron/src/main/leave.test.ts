/** "Leave without saving?" (leave.ts, src/shared/leave.ts); with real pages it is the `leave` flow (src/main/drive/leave.ts). */
import { describe, expect, test } from "bun:test";
import { leaveWords, windowClose } from "../shared/leave.ts";
import { Leave, type LeavePage, objecting } from "./leave.ts";
import { PageLoad } from "./page-load.ts";

const page = (name: string, ...frames: (() => Promise<unknown>)[]): LeavePage => ({ name, frames: () => frames.map((f) => ({ executeJavaScript: f })) });
const yes = async () => true;
const no = async () => false;
const never = () => new Promise<never>(() => {});
const names = (l: LeavePage[]) => l.map((p) => p.name);

function asker(answers: boolean[]) {
  const asked: string[][] = [];
  const take = (n: string[]) => (asked.push(n), answers.shift() ?? false);
  return { asked, leave: new Leave<null>({ ask: async (n) => take(n), askNow: take, log: () => {}, answerMs: 20 }) };
}

describe("which pages object", () => {
  test("any frame of a page counts, and a page that cannot answer does not", async () => {
    const gone: LeavePage = { name: "gone", frames: () => { throw new Error("destroyed"); } };
    const all = [page("plain", no), page("frame", no, yes), page("hung", never), page("crashed"), page("refuses", () => Promise.reject(new Error("x"))), page("half hung", never, yes), gone];
    expect(names(await objecting(all, 20))).toEqual(["frame", "half hung"]);
  });
});

describe("the question", () => {
  test("no page objects: goes on with nothing asked", async () => {
    const a = asker([]);
    expect(await a.leave.may("tab", () => [page("A", no)], () => null)).toBe(true);
    expect(a.asked).toEqual([]);
  });
  test("several pages are one question, and Stay is false", async () => {
    const a = asker([false]);
    expect(await a.leave.may("quit", () => [page("A", yes), page("B", no), page("C", yes)], () => null)).toBe(false);
    expect(a.asked).toEqual([["A", "C"]]);
  });
  test("a second press shares the answer; another close waits and looks at what is left", async () => {
    const a = asker([true, false]);
    let open = [page("A", yes), page("B", yes)];
    const one = a.leave.may("A", () => [open[0]!], () => null).then((ok) => ((open = open.slice(1)), ok));
    const again = a.leave.may("A", () => [open[0]!], () => null);
    const quit = a.leave.may("quit", () => open, () => null);
    expect(await Promise.all([one, again, quit])).toEqual([true, true, false]);
    expect(a.asked).toEqual([["A"], ["B"]]);
    // Asked afresh the next time.
    expect(await a.leave.may("quit", () => open, () => null)).toBe(false);
    expect(a.asked.length).toBe(3);
  });
  test("a dialog that cannot be shown does not lock the client", async () => {
    const leave = new Leave<null>({ ask: () => Promise.reject(new Error("no display")), askNow: () => false, log: () => {} });
    expect(await leave.may("quit", () => [page("A", yes)], () => null)).toBe(true);
  });
});

describe("the words", () => {
  test("one page by its name, several in a list, the rest counted, in both languages", () => {
    expect(leaveWords("en", ["Notes"])).toEqual({ message: "Leave “Notes”?", detail: "Changes you made there may not be saved.", leave: "Leave", stay: "Stay" });
    expect(leaveWords("zh", ["Notes"])).toMatchObject({ message: "离开“Notes”？", leave: "离开", stay: "留下" });
    const many = leaveWords("en", ["1", "2", "3", "4", "5", "6", "7"]);
    expect(many.message).toBe("Leave 7 pages?");
    expect(many.detail).toEndWith("• 5\nand 2 more");
    expect(leaveWords("en", ["x".repeat(200)]).message.length).toBeLessThan(80);
  });
});

test("closing the main window hides it, or asks as a quit where it ends the client", () => {
  expect(windowClose({ platform: "darwin", menuBar: false, quitting: false })).toBe("hide");
  expect(windowClose({ platform: "win32", menuBar: true, quitting: false })).toBe("hide");
  expect(windowClose({ platform: "win32", menuBar: false, quitting: false })).toBe("quit");
  expect(windowClose({ platform: "linux", menuBar: false, quitting: true })).toBe("close");
});

test("a paired Space's load is not begun again for the time a person took to answer", async () => {
  const loads: string[] = [];
  const load = new PageLoad({ load: (u) => loads.push(u), stop: () => {}, renew: async () => {}, failed: () => {} }, [40, 40], [40]);
  load.start("https://a.example/");
  // The dialog holds the process past the wait's end.
  Bun.sleepSync(60);
  load.asked();
  await Bun.sleep(10);
  expect(loads.length).toBe(1);
  await Bun.sleep(60);
  expect(loads.length).toBe(2);
  load.over();
  load.asked();
  expect(load.under).toBe(false);
});
