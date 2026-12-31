import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { describeStep, parseSuite, selectCases } from "./cases.ts";

const minimal = (steps: unknown[], extra: Record<string, unknown> = {}) => ({ cases: [{ id: "a-case", title: "A case", tags: ["x"], steps, ...extra }] });

describe("cases.yaml", () => {
  test("the checked-in case list reads and every case checks something", async () => {
    const suite = parseSuite(Bun.YAML.parse(await Bun.file(join(import.meta.dir, "cases.yaml")).text()));
    expect(suite.cases.length).toBeGreaterThan(20);
    // Each case starts on a page of the Server: `api` and every check run from one.
    for (const c of suite.cases) expect(Object.keys(c.steps[0]!)[0]).toMatch(/^(goto|viewport|device)$/);
  });
});

describe("parseSuite", () => {
  test("reads a case and the suite's allow list", () => {
    const s = parseSuite({ allow: ["favicon"], ...minimal([{ goto: "/" }, { see: 'role=heading[name="Home"]' }]) });
    expect(s.allow).toEqual(["favicon"]);
    expect(s.cases[0]!.steps).toEqual([{ goto: "/" }, { see: 'role=heading[name="Home"]' }]);
  });

  test("refuses what would make a case pass by doing nothing", () => {
    expect(() => parseSuite(minimal([{ goto: "/" }]))).toThrow(/no step checks anything/);
    expect(() => parseSuite(minimal([{ goto: "/" }, { sea: "x" }]))).toThrow(/unknown step "sea"/);
    expect(() => parseSuite(minimal([{ goto: "/", see: "x" }]))).toThrow(/exactly one key/);
    expect(() => parseSuite(minimal([{ goto: "inbox" }, { text: "x" }]))).toThrow(/path/);
    expect(() => parseSuite(minimal([{ goto: "/" }, { click: "role=button[name=Send]" }, { text: "x" }]))).toThrow(/role target/);
    expect(() => parseSuite(minimal([{ goto: "/" }, { viewport: 99 }, { text: "x" }]))).toThrow(/viewport/);
    expect(() => parseSuite(minimal([{ device: "toaster" }, { goto: "/" }, { text: "x" }]))).toThrow(/device/);
    expect(() => parseSuite(minimal([{ goto: "/" }, { safeArea: 34 }, { text: "x" }]))).toThrow(/safeArea/);
    expect(() => parseSuite(minimal([{ goto: "/" }, { api: { path: "api" } }]))).toThrow(/path starting with/);
    expect(() => parseSuite(minimal([{ goto: "/" }, { text: "x" }], { allow: ["("] }))).toThrow();
    expect(() => parseSuite({ cases: [...minimal([{ goto: "/" }, { text: "x" }]).cases, ...minimal([{ goto: "/" }, { text: "y" }]).cases] })).toThrow(/duplicate id/);
    expect(() => parseSuite({ cases: [] })).toThrow(/non-empty/);
    expect(() => parseSuite(minimal([{ goto: "/" }, { text: "x" }], { speech: true, apps: ["listener"] }))).toThrow(/speech/);
    expect(() => parseSuite(minimal([{ goto: "/" }, { text: "x" }], { peer: true, speech: true }))).toThrow(/peer/);
  });

  test("--only matches a tag, an id or a part of one", () => {
    const { cases } = parseSuite({
      cases: [
        { id: "chat-send", title: "t", tags: ["chat"], steps: [{ goto: "/" }, { text: "x" }] },
        { id: "inbox-window", title: "t", tags: ["inbox"], steps: [{ goto: "/" }, { text: "x" }] },
      ],
    });
    expect(selectCases(cases, ["chat"]).map((c) => c.id)).toEqual(["chat-send"]);
    expect(selectCases(cases, ["window"]).map((c) => c.id)).toEqual(["inbox-window"]);
    expect(selectCases(cases, []).length).toBe(2);
  });

  test("a step reads as one line in the report", () => {
    expect(describeStep({ click: 'role=button[name="Send"]' })).toBe('click role=button[name="Send"]');
    expect(describeStep({ type: { into: "textarea", text: "hi" } })).toBe('type {"into":"textarea","text":"hi"}');
  });
});
