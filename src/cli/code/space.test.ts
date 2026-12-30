import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { ChatSteps } from "../../space/agents/steps.ts";
import { DEVELOPER_AGENT } from "../../space/agents/builtin.ts";
import { testSpace, until } from "./testing-space.ts";
import type { CodeTurn, CodeView } from "./types.ts";
import { MAY_HAVE } from "./wire.ts";

/** The terminal chat over the real chat and Develop routes with a stand-in runtime, on this Space and on a peer. */

setDefaultTimeout(30_000);

type Space = Awaited<ReturnType<typeof testSpace>>;
let open: Space | undefined;
afterEach(async () => {
  const strays = open?.strays ?? [];
  await open?.close();
  open = undefined;
  expect(strays).toEqual([]);
});
const space = async (machine: string | null = null) => (open = await testSpace(machine));

const words = (t: CodeTurn | undefined) => (t?.steps ?? []).flatMap((s) => (s.kind === "text" ? [s.text] : [])).join("\n");
const people = (v: CodeView) => v.turns.map((t) => t.person);
const waiting = (v: CodeView) => v.turns.at(-1)?.steps.find((s) => s.kind === "approval" && s.state === "waiting");
const idle = (v: CodeView) => !v.running && !v.queued.length;

for (const machine of [null, "box"]) {
  describe(machine ? "on a peer" : "on this Space", () => {
    test("the first message makes the project and the session, once; a tool waits for the person's yes", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path }, { effort: "high" });
      expect(s.view()).toMatchObject({ place: { machine, path: at.path, project: "shop" }, session: null, permission: "ask", effort: "high", running: false, connection: "ok" });
      expect(at.count("POST", "/develop/sessions")).toBe(0);
      const sent = s.send("approve:ls");
      expect(await until(s, (v) => v.running)).toMatchObject({ session: null, turns: [{ person: "approve:ls", end: "running" }] });
      await sent;
      const ask = waiting(await until(s, (v) => !!waiting(v)));
      const asked = s.view();
      await s.answer(ask!.id, { decision: "allow" });
      const last = await s.settled();
      expect(last).toMatchObject({ end: "done", person: "approve:ls" });
      expect(last!.id).toBe(asked.turns[0]!.id);
      expect(words(last!)).toContain("done allow");
      expect(last!.steps.some((x) => x.output.includes("ran ls"))).toBe(true);
      await s.send("again");
      expect(words((await s.settled())!)).toContain("echo: again");
      expect(await at.develop.views()).toHaveLength(1);
      expect(at.count("POST", "/develop/projects")).toBe(1);
      expect(at.asked.filter((a) => a.path.endsWith("/chat")).map((a) => [a.body.develop, a.body.effort, a.body.permissionMode, a.body.interactive])).toEqual([[s.view().session, "high", "default", true], [s.view().session, "high", "default", true]]);
      // A second conversation of the directory uses the project that is there.
      await at.code.start({ machine, path: join(at.path, ".") });
      expect(at.count("POST", "/develop/projects")).toBe(1);
    });

    test("an approval answered in the panel first is no error here, and neither is a turn stopped there", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path });
      await s.send("approve:ls");
      const ask = waiting(await until(s, (v) => !!waiting(v)))!;
      const run = at.running()[0]!;
      expect((await at.panel("POST", `/agents/${DEVELOPER_AGENT}/runs/${run.id}/approvals/${ask.id.slice("approval:".length)}`, { decision: "deny" })).status).toBe(200);
      await s.answer(ask.id, { decision: "allow" });
      expect(words((await s.settled())!)).toContain("done deny");
      await s.answer(ask.id, { decision: "allow" });
      await s.send("wait");
      await until(s, (v) => v.running && at.running().length === 1);
      await at.panel("POST", `/agents/${DEVELOPER_AGENT}/runs/${at.running()[0]!.id}/stop`);
      expect((await s.settled())!).toMatchObject({ person: "wait", end: "stopped" });
    });

    test("a message to a running turn joins it; one it cannot take waits for its end, in order", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path });
      await s.send("wait");
      await s.send("faster please");
      expect(words((await s.settled())!)).toContain("heard: faster please");
      expect(people(s.view())).toEqual(["wait"]);
      await s.send("wait");
      at.spoil((a) => (a.path.endsWith("/steer") ? Response.json({ ok: false, error: "it cannot take a message now" }, { status: 409 }) : null));
      await Promise.all([s.send("one"), s.send("two")]);
      expect(s.view().queued).toEqual(["one", "two"]);
      expect(at.count("POST", "/steer")).toBe(2);
      at.heal();
      await at.panel("POST", `/agents/${DEVELOPER_AGENT}/runs/${at.running()[0]!.id}/steer`, { message: "go", requestId: crypto.randomUUID() });
      const last = await s.settled();
      expect(people(s.view())).toEqual(["wait", "wait", "one\n\ntwo"]);
      expect(last!.end).toBe("done");
    });

    test("stop hands back what waited", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path });
      await s.send("wait");
      at.spoil((a) => (a.path.endsWith("/steer") ? Response.json({ ok: false, error: "not now" }, { status: 409 }) : null));
      await s.send("later");
      expect(await s.stop()).toEqual(["later"]);
      expect(await s.settled()).toMatchObject({ person: "wait", end: "stopped" });
      expect(s.view()).toMatchObject({ queued: [], running: false });
      expect(await s.stop()).toEqual([]);
    });

    test("words added to the turn wait to be read; stop hands those that were not back, before the queue", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path });
      // Read when a call ends, 1.8 s from now: well after the stop.
      await s.send("long:2:900");
      await until(s, (v) => v.turns[0]!.steps.length > 0);
      await s.send("added words");
      await s.send("and more\non two lines");
      expect(s.view()).toMatchObject({ unread: ["added words", "and more\non two lines"], queued: [] });
      at.spoil((a) => (a.path.endsWith("/steer") ? Response.json({ ok: false, error: "not now" }, { status: 409 }) : null));
      await s.send("later");
      expect(await s.stop()).toEqual(["added words", "and more\non two lines", "later"]);
      expect(s.view()).toMatchObject({ unread: [], queued: [], running: false });
      // The runtime does not read them after all, in this turn or a next one.
      await s.send("next");
      expect(words((await s.settled())!)).toContain("echo: next");
      expect(s.view().turns.flatMap((t) => t.steps).filter((x) => x.kind === "steer")).toEqual([]);
    });

    test("words are part of the turn once read, also when that is known before the send is answered", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path });
      await s.send("long:3:60");
      await s.send("one");
      expect(s.view().unread).toEqual(["one"]);
      await until(s, (v) => !v.unread.length);
      const steers = () => s.view().turns[0]!.steps.filter((x) => x.kind === "steer").map((x) => x.text);
      expect(steers()).toEqual(["one"]);
      expect(await s.stop()).toEqual([]);
      await s.settled();
      // The Space has it and the agent read it, and no answer ever comes: it arrived.
      await s.send("wait");
      at.spoil((a) => (a.path.endsWith("/steer") ? "lost" : null));
      let ghost = false;
      s.subscribe(() => (ghost ||= s.view().unread.length > 0));
      await s.send("two");
      const last = await s.settled();
      expect(last!.steps.filter((x) => x.kind === "steer").map((x) => x.text)).toEqual(["two"]);
      expect([s.view().unread, s.view().queued, ghost]).toEqual([[], [], false]);
    });

    test("words a turn stopped in the panel did not read stay, are not sent by themselves, and are handed back when asked for", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path });
      await s.send("long:2:900");
      await until(s, (v) => v.turns[0]!.steps.length > 0);
      await s.send("added words");
      await at.panel("POST", `/agents/${DEVELOPER_AGENT}/runs/${at.running()[0]!.id}/stop`);
      expect(await s.settled()).toMatchObject({ end: "stopped" });
      expect(s.view()).toMatchObject({ unread: ["added words"], running: false });
      await s.send("next");
      await s.settled();
      expect(people(s.view())).toEqual(["long:2:900", "next"]);
      expect(s.view().unread).toEqual(["added words"]);
      expect(await s.stop()).toEqual(["added words"]);
      expect(s.view().unread).toEqual([]);
      expect(at.runs.list({ agent: DEVELOPER_AGENT })).toHaveLength(2);
    });

    test("a stream that drops in the middle of a turn is taken up where it was", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path });
      await s.send("long:4:15");
      let cuts = 0;
      let seen = 0;
      let retried = false;
      s.subscribe(() => {
        const v = s.view();
        retried ||= v.connection === "retrying";
        const said = words(v.turns[0]).length;
        if (!v.running || cuts >= 5 || said < seen + 40) return;
        seen = said;
        cuts++;
        for (const c of [...at.streams]) c.cut();
      });
      const last = (await s.settled())!;
      expect(cuts).toBeGreaterThan(1);
      expect(retried).toBe(true);
      expect(s.view().connection).toBe("ok");
      const whole = new ChatSteps();
      at.runs.subscribe(at.runs.list({ agent: DEVELOPER_AGENT })[0]!.id, 0, { onEvent: (e) => whole.apply(JSON.parse(e.line)), onEnd: () => {} });
      whole.finish();
      const shape = (steps: CodeTurn["steps"]) => steps.map((x) => [x.kind, x.text, x.name, x.output, x.state]);
      expect(shape(last.steps)).toEqual(shape(whole.snapshot()));
      expect(at.asked.filter((a) => a.path.endsWith("/events") && Number(a.query.get("after")) > 0).length).toBeGreaterThan(1);
      expect(people(s.view())).toEqual(["long:4:15"]);
    });

    test("a lost answer is asked for again, never sent as a second message", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path });
      let lost = 0;
      at.spoil((a) => ((a.path.endsWith("/chat") || (a.path.endsWith("/develop/sessions") && a.method === "POST")) && lost++ % 2 === 0 ? "lost" : null));
      await s.send("only once");
      expect(await s.settled()).toMatchObject({ person: "only once", end: "done" });
      expect(lost).toBeGreaterThanOrEqual(4);
      expect(at.runs.list({ agent: DEVELOPER_AGENT })).toHaveLength(1);
      expect(await at.develop.views()).toHaveLength(1);
      // Nobody can say: the person is told so, and it is shown once the Space can be asked.
      at.spoil((a) => (a.path.endsWith("/chat") ? "lost" : null));
      await expect(s.send("did it arrive")).rejects.toThrow(MAY_HAVE);
      await until(s, (v) => idle(v) && v.turns.length === 2);
      expect(people(s.view())).toEqual(["only once", "did it arrive"]);
      expect(at.runs.list({ agent: DEVELOPER_AGENT })).toHaveLength(2);
    });

    test("gone on with while a turn runs: what was said before, and the turn once", async () => {
      const at = await space(machine);
      const first = await at.code.start({ machine, path: at.path });
      await first.send("hello");
      await first.settled();
      await first.send("long:8:30");
      await until(first, (v) => words(v.turns.at(-1)).length > 200);
      first.close();
      const all = await at.code.resumable(machine ? { machine } : { machine, path: at.path });
      expect(all).toMatchObject([{ machine, session: 1, state: "working", title: "hello" }]);
      const s = await at.code.resume(all[0]!);
      expect(s.view()).toMatchObject({ session: 1, title: "hello", running: true, turns: [{ person: "hello", end: "done" }, { person: "long:8:30", end: "running" }] });
      expect(words(s.view().turns[0])).toContain("echo: hello");
      await s.send("on");
      const whole = (await s.settled())!;
      expect(whole.steps.filter((x) => x.kind === "tool")).toHaveLength(8);
      await s.send("and more");
      await s.settled();
      expect(people(s.view())).toEqual(["hello", "long:8:30", "and more"]);
      // Read back whole when nothing runs.
      const again = (await at.code.resume(all[0]!)).view();
      expect([people(again), again.running]).toEqual([people(s.view()), false]);
      const shape = (t: CodeTurn) => t.steps.map((x) => [x.kind, x.text]);
      expect(again.turns.map(shape)).toEqual(s.view().turns.map(shape));
    });

    test("turns begun in the panel, and by the agent itself, are shown", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path });
      await s.send("hello");
      await s.settled();
      await at.panel("POST", `/agents/${DEVELOPER_AGENT}/chat`, { message: "from the phone", develop: s.view().session, interactive: true });
      await until(s, (v) => idle(v) && v.turns.length === 2);
      expect(s.view().turns[1]).toMatchObject({ person: "from the phone", end: "done" });
      await s.send("bg:2");
      await until(s, (v) => idle(v) && v.turns.some((t) => words(t).includes("woke 2")));
      expect(s.view().turns.filter((t) => t.person === null).length).toBeGreaterThan(0);
      expect(new Set(s.view().turns.map((t) => t.id)).size).toBe(s.view().turns.length);
    });

    test("compact, and the Space's own words when it refuses", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path });
      await expect(s.compact()).rejects.toThrow("Nothing was said yet");
      await s.send("hello");
      await s.settled();
      await s.compact("the plan");
      const last = await s.settled();
      expect(last).toMatchObject({ person: "/compact the plan", end: "done" });
      expect(last!.steps.some((x) => x.kind === "notice")).toBe(true);
      expect(at.asked.filter((a) => a.path.endsWith("/chat")).at(-1)!.body.command).toBe("compact");
      const long = await s.send("x".repeat(20_001)).then(() => "", (e: Error) => e.message);
      expect(long).toContain("20000");
      expect(long).not.toMatch(/^\d/);
      expect(people(s.view())).toEqual(["hello", "/compact the plan"]);

      // A directory that is gone by the first message: one nothing runs in yet, since Windows keeps a process's own.
      const gone = join(at.path, "gone");
      await mkdir(gone);
      const other = await at.code.start({ machine, path: gone });
      await rm(gone, { recursive: true });
      expect(await other.send("still there?").then(() => "", (e: Error) => e.message)).toContain("gone");
      expect(other.view().turns).toEqual([]);
      await expect(at.code.start({ machine, path: gone })).rejects.toThrow("no such directory");
    });

    test("two conversations at once hear nothing of each other: not a turn, not a job", async () => {
      const at = await space(machine);
      const a = await at.code.start({ machine, path: at.path });
      const b = await at.code.start({ machine, path: at.path });
      // The first turn of `a` is not heard from for a while, so `a` has no name to know its own turns by.
      let first = "";
      at.spoil(({ path }) => {
        const run = /\/runs\/([^/]+)\/events$/.exec(path)?.[1];
        if (run) first ||= run;
        return run && run === first ? new Response("", { status: 503 }) : null;
      });
      await a.send("wait");
      await until(a, (v) => v.connection === "retrying");
      for (const m of ["b1", "b2"]) {
        await b.send(m);
        await b.settled();
      }
      at.heal();
      await a.send("go");
      await a.settled();
      expect([people(a.view()), people(b.view())]).toEqual([["wait"], ["b1", "b2"]]);
      // A job of `a` that goes on, under the name a job of `b` has that ends.
      const recorded = join(at.path, "recorded.jsonl");
      const lines = [
        { type: "assistant", message: { content: [{ type: "tool_use", id: "bg-tool", name: "Bash", input: { command: "sleep 9", run_in_background: true } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bg-tool", content: "Command running in background with ID: job-9." }] } },
        { type: "result", subtype: "success", is_error: false, result: "" },
      ];
      await Bun.write(recorded, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
      await a.send(`fixture:${recorded}`);
      await a.settled();
      const job = (v: CodeView) => v.turns.flatMap((t) => t.steps).find((x) => x.id === "tool:bg-tool")?.state;
      expect(job(a.view())).toBe("background");
      await b.send("bg:1");
      await until(b, (v) => idle(v) && v.turns.some((t) => words(t).includes("woke 1")) && job(v) === "completed");
      const [own, others] = [people(a.view()), people(b.view())];
      // A turn from the panel is the last each of them hears of: all before it was heard by then.
      for (const s of [a, b]) {
        await at.panel("POST", `/agents/${DEVELOPER_AGENT}/chat`, { message: "last", develop: s.view().session, interactive: true });
        await until(s, (v) => idle(v) && v.turns.at(-1)!.person === "last");
      }
      await a.send("a again");
      await a.settled();
      expect([people(a.view()), people(b.view())]).toEqual([[...own, "last", "a again"], [...others, "last"]]);
      expect(job(a.view())).toBe("background");
      expect(own).toHaveLength(2);
    });

    for (const [how, over] of [["stopped", { end: "failed", error: "ai-space shut down during the turn" }], ["killed", { end: "failed", error: "ai-space restarted during the turn" }], ["forgotten", { end: "lost", error: expect.stringContaining("unknown run") }]] as const) {
      test(`a Space that comes back in the middle of a turn (${how}): the turn is over, and the next message goes`, async () => {
        const at = await space(machine);
        const s = await at.code.start({ machine, path: at.path });
        await s.send("hello");
        await s.settled();
        await s.send("long:9:300");
        await until(s, (v) => words(v.turns.at(-1)).length > 0);
        await s.send("added words");
        await at.down();
        await until(s, (v) => v.connection === "retrying");
        expect(s.view().running).toBe(true);
        at.up(how);
        const last = await s.settled();
        expect(last).toMatchObject(over);
        expect(words(last!).length).toBeGreaterThan(0);
        expect(await s.stop()).toEqual(["added words"]);
        await until(s, (v) => v.connection === "ok");
        await s.send("next");
        expect(await s.settled()).toMatchObject({ person: "next", end: "done" });
        expect(people(s.view())).toEqual(["hello", "long:9:300", "next"]);
      });
    }

    test("a first message that is refused leaves nothing to go on with, and the next one goes with the settings chosen since", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path }, { model: "nope/nope" });
      await expect(s.send("hello")).rejects.toThrow("runtime nope is not configured");
      await expect(s.send("x".repeat(20_001))).rejects.toThrow("longer than 20000 characters");
      expect(s.view()).toMatchObject({ title: "", turns: [], running: false });
      expect(await at.develop.views()).toHaveLength(1);
      expect(await at.code.resumable(machine ? { machine } : { machine, path: at.path })).toEqual([]);
      const [model] = await s.models();
      await s.set({ model: model!.value, permission: "plan" });
      await s.send("hello again");
      expect(await s.settled()).toMatchObject({ end: "done" });
      expect(s.view().title).toBe("hello again");
      expect(at.asked.filter((a) => a.path.endsWith("/chat")).at(-1)!.body).toMatchObject({ model: model!.value, permissionMode: "plan" });
      if (!machine) expect((await at.develop.views())[0]).toMatchObject({ model: model!.value, permission: "plan" });
      expect((await at.code.resumable()).map((r) => r.title)).toEqual(["hello again"]);
    });

    test("where the level cannot be read it is \"ask first\"", async () => {
      const at = await space(machine);
      at.state.level = "full";
      expect((await at.code.start({ machine, path: at.path })).view().permission).toBe("full");
      at.spoil((a) => (a.path === "/api/permissions/resolve" ? Response.json({ ok: false, error: "no" }, { status: 500 }) : null));
      const s = await at.code.start({ machine, path: at.path });
      expect(s.view().permission).toBe("ask");
      await s.send("hello");
      await s.settled();
      expect(at.asked.find((a) => a.path.endsWith("/chat"))!.body.permissionMode).toBe("default");
    });

    test("nothing goes on after it is left", async () => {
      const at = await space(machine);
      const s = await at.code.start({ machine, path: at.path });
      await s.send("wait");
      await until(s, (v) => v.turns[0]!.steps.length > 0);
      let told = 0;
      s.subscribe(() => told++);
      s.close();
      await s.settled();
      while (at.streams.size) await Bun.sleep(5);
      const asked = at.asked.length;
      await Bun.sleep(100);
      expect([told, at.asked.length - asked, at.running().length]).toEqual([0, 0, 1]);
      await expect(s.send("x")).rejects.toThrow("left");
    });
  });
}

describe("around a conversation", () => {
  test("settings are kept with the session here, and travel with each turn", async () => {
    const at = await space();
    at.state.level = "edit";
    const s = await at.code.start({ machine: null, path: at.path });
    expect(s.view().permission).toBe("edit");
    const models = await s.models();
    expect(models.length).toBeGreaterThan(0);
    await s.set({ permission: "plan", model: models[0]!.value });
    expect(s.view()).toMatchObject({ model: models[0]!.value, modelLabel: models[0]!.model });
    await s.send("hello");
    await s.settled();
    await s.set({ permission: "full", model: null, effort: "low" });
    expect((await at.develop.views())[0]).toMatchObject({ permission: "full", model: null, effort: "low" });
    await s.send("more");
    await s.settled();
    expect(at.asked.filter((a) => a.path.endsWith("/chat")).map((a) => [a.body.model, a.body.permissionMode, a.body.effort])).toEqual([[models[0]!.value, "plan", undefined], [undefined, "bypassPermissions", "low"]]);
    const back = await at.code.resume((await at.code.resumable())[0]!, { permission: "ask" });
    expect(back.view()).toMatchObject({ permission: "ask", effort: "low", place: { path: at.path, project: "shop" } });
    expect((await at.develop.views())[0]!.permission).toBe("ask");
  });

  test("on a peer they stay here, and what it does not serve is not asked for", async () => {
    const at = await space("box");
    const s = await at.code.start({ machine: "box", path: at.path });
    expect((await s.models()).length).toBeGreaterThan(0);
    await s.send("hello");
    await s.settled();
    await s.set({ permission: "plan" });
    await s.send("more");
    await s.settled();
    expect(at.asked.filter((a) => a.path.endsWith("/chat")).map((a) => a.body.permissionMode)).toEqual(["default", "plan"]);
    expect(await s.files("a")).toEqual([]);
    expect(await at.code.machines()).toMatchObject([{ name: "box", online: true }]);
    await expect(at.code.resumable({ machine: "box", path: at.path })).rejects.toThrow("box does not say in which directory");
    expect(await at.code.resumable({ path: at.path }).catch(() => at.strays.splice(0) && [])).toEqual([]);
  });

  test("a peer's conversation never goes on freer than \"ask first\" unless the person says so", async () => {
    const at = await space("box");
    const s = await at.code.start({ machine: "box", path: at.path }, { permission: "plan" });
    await s.send("hello");
    await s.settled();
    const [c] = await at.code.resumable();
    const resumed = async (level: string, permission?: "full") => {
      at.state.level = level;
      return (await at.code.resume(c!, permission ? { permission } : {})).view().permission;
    };
    expect([await resumed("full"), await resumed("edit"), await resumed("ask"), await resumed("plan"), await resumed("ask", "full")]).toEqual(["ask", "ask", "ask", "plan", "full"]);
  });

  test("a directory is known by its real path, and one below a project is a place of its own", async () => {
    const at = await space();
    await mkdir(join(at.path, "src"));
    await Bun.write(join(at.path, "src", "index.ts"), "x");
    const link = join(at.path, "..", "link");
    await symlink(at.path, link, "junction");
    const outer = await at.code.start({ machine: null, path: link });
    expect(outer.view().place.path).toBe(at.path);
    expect(await outer.files("index")).toEqual(["src/index.ts"]);
    const inside = await at.code.start({ machine: null, path: join(at.path, "src") });
    expect(inside.view().place).toMatchObject({ path: join(at.path, "src"), project: "src" });
    await outer.send("one");
    await outer.settled();
    expect(await outer.files("index")).toEqual(["src/index.ts"]);
    await inside.send("two");
    await inside.settled();
    expect((await at.code.projects(null)).map((p) => p.name)).toEqual(["src", "shop"]);
    expect((await at.code.resumable()).map((r) => r.title)).toEqual(["two", "one"]);
    expect((await at.code.resumable({ machine: null, path: link })).map((r) => r.title)).toEqual(["one"]);
  });

  test("how full the context is, and where a peer's conversation works, are taken from the runtime's own words", async () => {
    const at = await space("box");
    const s = await at.code.start({ machine: "box", path: at.path });
    await s.send("hello");
    await s.settled();
    expect(s.view().context).toBeUndefined();
    const back = await at.code.resume((await at.code.resumable())[0]!);
    expect(back.view().place).toEqual({ machine: "box", path: "", project: "" });
    const recorded = join(at.path, "recorded.jsonl");
    const lines = [
      { type: "system", subtype: "init", cwd: at.path },
      { type: "assistant", message: { model: "opus", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 1000, cache_read_input_tokens: 40_000, output_tokens: 0 } } },
      { type: "result", subtype: "success", is_error: false, result: "hi", modelUsage: { haiku: { contextWindow: 100_000 }, opus: { contextWindow: 200_000 } } },
    ];
    await Bun.write(recorded, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    await back.send(`fixture:${recorded}`);
    await back.settled();
    expect(back.view()).toMatchObject({ place: { machine: "box", path: at.path, project: "shop" }, context: { used: 41_000, window: 200_000 } });
  });

  test("changes are told once a tick, and what did not change stays the same object", async () => {
    const at = await space();
    const s = await at.code.start({ machine: null, path: at.path });
    expect(s.view()).toBe(s.view());
    let told = 0;
    s.subscribe(() => told++);
    await Promise.all([s.set({ effort: "low" }), s.set({ effort: "high" })]);
    await new Promise((r) => setImmediate(r));
    expect(told).toBe(1);
    await s.send("one");
    await s.settled();
    const [first] = s.view().turns;
    await s.send("two");
    await s.settled();
    expect(s.view().turns[0]).toBe(first!);
  });
});
