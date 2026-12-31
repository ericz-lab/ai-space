import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoard, openBoard } from "./swarm.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-swarm-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const newHome = () => {
  const home = join(root, `h${++n}`);
  mkdirSync(home);
  return home;
};
const script = (code: string, ...args: string[]) => {
  const path = join(root, `s${++n}.ts`);
  writeFileSync(path, `import { openBoard } from ${JSON.stringify(join(import.meta.dir, "swarm.ts"))};\nconst [home, id, me] = process.argv.slice(2) as [string, string, string];\nconst board = openBoard(home, id)!;\n${code}`);
  return Bun.spawn([process.execPath, path, ...args], { stdout: "pipe", stderr: "inherit" });
};
const swarm = (home: string, tasks: string[] = [], names = ["a", "b"]) => createBoard(home, { goal: "g", members: names.map((name) => ({ name, role: `${name}'s part` })), tasks });
const never = new AbortController().signal;

describe("tasks", () => {
  test("claim, done, release, and what each refusal says", () => {
    const b = swarm(newHome(), ["one", "two"]);
    expect(b.claim("a", 1)).toMatchObject({ id: 1, owner: "a", state: "claimed" });
    expect(b.claim("b", 1)).toEqual({ error: '"a" has #1. Take another one. Open tasks: #2.' });
    expect(b.claim("a", 2)).toMatchObject({ error: expect.stringContaining("still hold #1") });
    expect(b.claim("a")).toMatchObject({ id: 1 });
    expect(b.done("b", 1, "x")).toMatchObject({ error: expect.stringContaining('"a" does') });
    expect(b.done("a", 1, "in x.ts")).toMatchObject({ state: "done", result: "in x.ts", owner: "a" });
    expect(b.done("a", 1, "again")).toEqual({ error: "#1 is done already." });
    expect(b.claim("b", 1)).toMatchObject({ error: expect.stringContaining("done already") });
    expect(b.claim("b")).toMatchObject({ id: 2 });
    expect(b.release("b", undefined)).toMatchObject({ id: 2, state: "open", owner: null });
    expect(b.claim("a", 9)).toMatchObject({ error: expect.stringContaining("no task #9") });
    expect(b.claim("stranger", 2)).toMatchObject({ error: expect.stringContaining("Only a member") });
    b.close();
  });

  test("what a member held is open again when it ends", () => {
    const b = swarm(newHome(), ["one"]);
    b.claim("a");
    b.leave("a");
    expect(b.view().tasks[0]).toMatchObject({ state: "open", owner: null, left_by: "a" });
    expect(b.claim("a")).toMatchObject({ error: expect.any(String) });
    expect(b.claim("b")).toMatchObject({ id: 1, owner: "b" });
    expect(b.done("b", undefined, "r")).toMatchObject({ left_by: null });
    b.close();
  });

  test("8 processes claim from 40 tasks at once: each task is done by exactly one", async () => {
    const home = newHome();
    const names = Array.from({ length: 8 }, (_, i) => `m${i}`);
    const b = swarm(home, Array.from({ length: 40 }, (_, i) => `t${i}`), names);
    const out = (await Promise.all(
      names.map((name) => {
        const p = script(
          `board.join(me, "");
const got: number[] = [];
for (;;) { const t = board.claim(me); if ("error" in t) break; got.push(t.id); await Bun.sleep(Math.random() * 3); const d = board.done(me, t.id, me); if ("error" in d) throw new Error(d.error); board.post(me, "did " + t.id); }
console.log(JSON.stringify(got));`,
          home, b.id, name,
        );
        return new Response(p.stdout).json();
      }),
    )) as number[][];
    expect(out.flat().toSorted((x, y) => x - y)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    const view = b.view();
    for (const [i, mine] of out.entries()) expect(view.tasks.filter((t) => t.owner === names[i]).map((t) => t.id).toSorted((x, y) => x - y)).toEqual(mine.toSorted((x, y) => x - y));
    expect(view.posts).toHaveLength(40);
    b.close();
  }, 15_000);

  test("8 processes ask for the same task at the same moment: one gets it", async () => {
    const home = newHome();
    const names = Array.from({ length: 8 }, (_, i) => `m${i}`);
    const b = swarm(home, ["the one"], names);
    const at = String(Date.now() + 700);
    const got = await Promise.all(
      names.map(async (name) => {
        const p = script(`board.join(me, ""); while (Date.now() < ${at}); const t = board.claim(me, 1); console.log("error" in t ? "no" : "yes"); await Bun.sleep(500);`, home, b.id, name);
        return (await new Response(p.stdout).text()).trim();
      }),
    );
    expect(got.filter((g) => g === "yes")).toHaveLength(1);
    b.close();
  }, 15_000);

  test("a member whose process was killed loses its task to the next who asks", async () => {
    const home = newHome();
    const b = swarm(home, ["one"]);
    const p = script(`board.join(me, ""); board.claim(me); console.log("mine"); await Bun.sleep(20_000);`, home, b.id, "a");
    await p.stdout.getReader().read();
    expect(b.claim("b", 1)).toMatchObject({ error: expect.stringContaining('"a" has #1') });
    p.kill(9);
    await p.exited;
    expect(b.claim("b", 1)).toMatchObject({ owner: "b", left_by: "a" });
    expect(b.view().members.find((m) => m.name === "a")?.state).toBe("ended");
    b.close();
  });
});

describe("posts", () => {
  test("a member is shown each post of the others once; the view has them all", () => {
    const b = swarm(newHome());
    b.post("a", "the port is 4000");
    b.post("b", "mine");
    expect(b.read("b").posts.map((p) => p.text)).toEqual(["the port is 4000"]);
    expect(b.read("b").posts).toEqual([]);
    expect(b.read("a").posts.map((p) => p.text)).toEqual(["mine"]);
    expect(b.view().posts).toHaveLength(2);
    b.close();
  });
});

describe("waiting ends", () => {
  test("with news of another, not with one's own", async () => {
    const home = newHome();
    const b = swarm(home);
    const other = openBoard(home, b.id)!;
    b.post("a", "own");
    b.read("a");
    const waiting = b.waitForNews("a", 5000, never);
    await Bun.sleep(50);
    other.post("b", "news");
    expect(await waiting).toBe("news");
    b.close();
    other.close();
  });

  test("when all wait, and when the others have ended", async () => {
    const b = swarm(newHome());
    b.read("a");
    b.read("b");
    const started = Date.now();
    const first = b.waitForNews("a", 1500, never);
    await Bun.sleep(20);
    expect(await b.waitForNews("b", 1500, never)).toBe("all_wait");
    expect(Date.now() - started).toBeLessThan(1000);
    b.leave("b");
    expect(await first).toBe("news");
    b.read("a");
    expect(await b.waitForNews("a", 1500, never)).toBe("alone");
    b.close();
  });

  test("for somebody who is no member: with what changes from then on", async () => {
    const b = swarm(newHome());
    expect(await b.waitForNews("main", 100, never)).toBe("timeout");
    const waiting = b.waitForNews("main", 5000, never);
    await Bun.sleep(20);
    b.post("a", "news");
    expect(await waiting).toBe("news");
    b.leave("a");
    b.leave("b");
    expect(await b.waitForNews("main", 5000, never)).toBe("alone");
    b.close();
  });

  test("by itself, and on a stop", async () => {
    const b = swarm(newHome());
    b.read("a");
    expect(await b.waitForNews("a", 100, never)).toBe("timeout");
    expect(await b.waitForNews("a", 60_000, AbortSignal.timeout(100))).toBe("timeout");
    b.close();
  });
});

test("a board that is not there is null", () => {
  expect(openBoard(newHome(), "abc")).toBeNull();
  expect(openBoard(newHome(), "../x")).toBeNull();
});
