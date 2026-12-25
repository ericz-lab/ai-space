import { describe, expect, test } from "bun:test";
import { DEFAULT_INTERFACE, type Interface, type InterfacePatch, type InterfaceView } from "../space/interface/types.ts";
import { NOW, goldenFile } from "./testing-golden.ts";
import { runCli, type testIo } from "./testing.ts";

const golden = goldenFile(import.meta.path);
const LIGHT = { ground: "#f3f7f4", sheet: "#ffffff", text: "#16211b", accent: "#1f7a4d" };
const PARTS: Interface["parts"] = [{ id: "a1", place: "rail-bottom", ref: "widget:todo/today", h: 120 }, { id: "b2", place: "talk", ref: "component:3f9a", h: 80 }];

const view = (p: { look?: Partial<Interface["look"]>; layout?: Partial<Interface["layout"]>; parts?: Interface["parts"]; rail?: string[]; rev?: number; changes?: InterfaceView["changes"] } = {}): InterfaceView => ({
  ok: true,
  interface: { look: { ...DEFAULT_INTERFACE.look, ...p.look }, layout: { ...DEFAULT_INTERFACE.layout, ...p.layout }, parts: p.parts ?? [] },
  rail: p.rail ?? ["dashboard:home", "agent:space/director", "app:calendar"],
  rev: p.rev ?? 4,
  changes: p.changes ?? [{ at: NOW - 300_000, by: "space/assistant", what: ["colours", "rail"] }, { at: NOW - 900_000, by: null, what: ["theme"] }],
});
const says = (...bodies: unknown[]) => (t: ReturnType<typeof testIo>) => bodies.forEach((body) => t.scripted.reply({ status: 200, body }));
const refused = (status: number, error: string) => (t: ReturnType<typeof testIo>) => t.scripted.reply({ status, body: { ok: false, error } });
const TURN = { env: { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_TOKEN: "op-token", SPACE_RUN_TOKEN: "srt_turn" } };
/** The body of the one PATCH a command made. */
const sent = async (argv: string[], now = view()) => {
  const r = await runCli(["interface", ...argv], says(now, view({ ...now.interface, rail: [...now.rail, "builtin:tasks"], rev: now.rev + 1 }), { ok: true, apps: ["calendar"], widgets: [] }), TURN);
  const patch = r.calls.find((c) => c.method === "PATCH");
  expect([argv, r.code, r.err, patch?.headers.authorization]).toEqual([argv, 0, [], "Bearer srt_turn"]);
  return patch!.body as InterfacePatch;
};

golden.case("interface help: every field, place and rule", ["interface", "help"]);
golden.case("interface show: nothing set", ["interface", "show"], says(view({ rail: [], rev: 0, changes: [] })));
golden.case("interface show: colours, a layout and two parts", ["interface", "show"], says(view({ look: { theme: "plain", light: LIGHT, radius: 8 }, layout: { hide: ["inbox"], title: "What now?", shortcuts: ["app", { label: "Plan", text: "Plan my day, please" }] }, parts: PARTS })));
golden.case("interface set: a theme under own colours", ["interface", "set", "--theme", "warm"], says(view({ look: { light: LIGHT } }), view({ look: { theme: "warm", light: LIGHT }, rev: 5, changes: [{ at: NOW, by: null, what: ["theme"] }] })));
golden.case("interface set: colours the Server refuses", ["interface", "set", "--light", "accent=#aaaaaa"], (t) => {
  says(view({ look: { light: LIGHT } }))(t);
  refused(400, "look.light cannot be read: light: accent #aaaaaa on sheet #ffffff is 2.3:1, at least 4.5:1 is needed")(t);
});
golden.case("interface rail add: at the top", ["interface", "rail", "add", "app:todo", "--at", "1"], says(view(), view({ rail: ["app:todo", "dashboard:home", "agent:space/director", "app:calendar"], rev: 5, changes: [{ at: NOW, by: null, what: ["rail"] }] }), { ok: true, apps: ["calendar"], widgets: [] }));
golden.case("interface add: a component in the conversation", ["interface", "add", "talk", "component:3f9a", "--height", "80"], says(view(), view({ parts: PARTS, rev: 5, changes: [{ at: NOW, by: null, what: ["parts"] }] })));
golden.case("interface undo: the last change", ["interface", "undo"], says(view(), view({ rev: 5, changes: view().changes.slice(1) })));
golden.case("interface reset: the defaults", ["interface", "reset"], says(view(), view({ rev: 5, changes: [{ at: NOW, by: null, what: ["theme", "start"] }] })));

describe("space interface", () => {
  test("set sends only the named fields, on the copy it read, and default puts one back", async () => {
    expect(await sent(["set", "--text", "large", "--rail-side", "right", "--rail-width", "300", "--recent", "10", "--hide", "inbox,all", "--open", "app:calendar", "--title", "What now?"])).toEqual({
      look: { text: "large" },
      layout: { railSide: "right", railWidth: 300, recent: 10, hide: ["inbox", "all"], open: "app:calendar", title: "What now?" },
      base: 4,
    });
    expect(await sent(["set", "--theme", "default", "--light", "default", "--radius", "default", "--hide", "none", "--title", "default", "--shortcuts", "default"])).toEqual({
      look: { theme: null, light: null, radius: null },
      layout: { hide: [], title: null, shortcuts: ["app", "dashboard", "project"] },
      base: 4,
    });
  });

  test("one colour goes over the scheme's own; the first time all four are needed", async () => {
    expect((await sent(["set", "--light", "accent=0A5C36"], view({ look: { light: LIGHT } }))).look).toEqual({ light: { ...LIGHT, accent: "#0A5C36" } });
    const r = await runCli(["interface", "set", "--dark", "accent=#7cbcff"], says(view()));
    expect([r.code, r.calls.length, r.err[0]]).toEqual([2, 1, expect.stringContaining("dark has no colours of its own yet: give all four")]);
  });

  test("a shortcut keeps the commas of its text", async () => {
    expect((await sent(["set", "--shortcuts", "app,Plan=Plan my day, then rest,project"])).layout).toEqual({ shortcuts: ["app", { label: "Plan", text: "Plan my day, then rest" }, "project"] });
  });

  test("rail set gives the whole list; rail add leaves what is pinned where it is", async () => {
    expect((await sent(["rail", "set", "app:calendar"])).rail).toEqual(["app:calendar"]);
    expect((await sent(["rail", "add", "app:calendar", "builtin:tasks"])).rail).toEqual(["dashboard:home", "agent:space/director", "app:calendar", "builtin:tasks"]);
  });

  test("a part is resized by adding it again and removed by its number", async () => {
    const now = view({ parts: PARTS });
    expect((await sent(["add", "talk", "component:3f9a", "--height", "200"], now)).parts).toEqual([PARTS[0]!, { ...PARTS[1]!, h: 200 }]);
    const r = await runCli(["interface", "remove", "1"], says(now, now, view({ parts: [PARTS[1]!], rev: 5 })));
    expect((r.calls[2]!.body as InterfacePatch).parts).toEqual([PARTS[1]!]);
  });

  test("rail move and remove name the entry as it was when they were typed", async () => {
    const newer = view({ rail: ["app:new", ...view().rail], rev: 5 });
    const run = (argv: string[]) => runCli(["interface", "rail", ...argv], (t) => {
      says(view(), view())(t);
      refused(409, "the interface changed meanwhile")(t);
      says(newer, { ...newer, rev: 6 })(t);
    });
    const moved = await run(["move", "3", "1"]);
    expect(moved.calls.at(-1)!.body).toEqual({ rail: ["app:calendar", "app:new", "dashboard:home", "agent:space/director"], base: 5 });
    expect((await run(["remove", "1", "app:calendar"])).calls.at(-1)!.body).toEqual({ rail: ["app:new", "agent:space/director"], base: 5 });
  });

  test("a dashboard that is not there fails, and an app that is not here is mentioned", async () => {
    const r = await runCli(["interface", "rail", "add", "dashboard:nope", "app:calender"], says(view(), view({ rail: [...view().rail, "app:calender"], rev: 5 }), { ok: true, apps: ["calendar"], widgets: [] }));
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toContain("app:calender is not among the apps here now");
    expect(r.err.at(-1)).toContain("not pinned, there is no such dashboard: dashboard:nope");
  });

  test("a mistake is refused before anything is asked, with what to do instead", async () => {
    for (const [argv, hint] of [
      [["set"], "space interface show lists every field"],
      [["set", "--radius", "round"], "--radius is a whole number"],
      [["set", "--theme", "neon"], "--theme is aurora, plain"],
      [["set", "--hide", "settings"], "--hide is recent, all, inbox"],
      [["set", "--light", "background=#fff"], "ground=#..,sheet=#.."],
      [["set", "--shortcuts", "apps"], "--shortcuts is a list of app"],
      [["add", "foot", "component:3f9a"], "rail-top (in the rail, under New)"],
      [["add", "talk", "3f9a"], "space component create makes one"],
      [["rail", "pin", "app:x"], "rail takes show, set, add"],
      [["remove", "9"], "no part 9; space interface show lists them"],
    ] as const) {
      const r = await runCli(["interface", ...argv], says(view({ parts: PARTS }), view()));
      expect([argv, r.code, r.err[0]]).toEqual([argv, 2, expect.stringContaining(hint)] as never);
      expect(r.calls.filter((c) => c.method !== "GET")).toEqual([]);
    }
  });

  test("--json prints the Server's answer and nothing else", async () => {
    const r = await runCli(["interface", "rail", "add", "builtin:tasks", "--json"], says(view(), view({ rail: ["builtin:tasks"], rev: 5 })));
    expect(JSON.parse(r.out.join("\n"))).toMatchObject({ ok: true, rev: 5 });
  });
});
