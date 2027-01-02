import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { addTermText } from "../gateway/speech-edit.ts";
import { correctionsOf, correctionsSystem, createCorrectionsRoutes, SpokenCorrections } from "./corrections.ts";

const edit = { kind: "fix", old: "上海", now: "北京", said: "不对，北京" };

function served(answer: () => Promise<string>) {
  const db = new Database(":memory:"), asked: string[] = [], added: string[] = [];
  const routes = createCorrectionsRoutes({
    corrections: new SpokenCorrections(db),
    terms: () => ["ai-space"],
    ask: (prompt) => (asked.push(prompt), answer()),
    addTerm: async (term) => {
      if (term.includes(",")) throw new Error("no comma");
      added.push(term);
      return ["ai-space", term];
    },
  });
  const call = async (path: string, method: "GET" | "PUT" | "POST", body?: unknown) => {
    const req = Object.assign(new Request(`http://x${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { params: {} });
    const r = await routes[path]![method]!(req);
    return { status: r.status, ...((await r.json()) as Record<string, unknown>) } as Record<string, unknown>;
  };
  return { db, asked, added, call };
}

test("on until it is turned off, and then no model is asked", async () => {
  const s = served(async () => JSON.stringify({ edits: [edit] }));
  const at = "/api/voice/corrections";
  expect(await s.call(at, "GET")).toMatchObject({ on: true });
  expect(await s.call(at, "POST", { text: "周末去上海，不对，北京。" })).toEqual({ status: 200, ok: true, edits: [edit] });
  expect(await s.call(at, "PUT", { on: "no" })).toMatchObject({ status: 400 });
  expect(await s.call(at, "PUT", { on: false })).toMatchObject({ on: false });
  expect(new SpokenCorrections(s.db).on).toBe(false);
  expect(await s.call(at, "POST", { text: "周末去上海，不对，北京。" })).toMatchObject({ edits: [] });
  expect(s.asked.length).toBe(1);
});

test("no words, no model: said as such", async () => {
  const s = served(async () => {
    throw new Error("the budget is used up");
  });
  expect((await s.call("/api/voice/corrections", "POST", { text: " " })).status).toBe(400);
  expect(await s.call("/api/voice/corrections", "POST", { text: "不对" })).toMatchObject({ status: 503, error: "no model answered: the budget is used up" });
});

test("an answer in another form is no correction", () => {
  expect(correctionsOf("```json\n" + JSON.stringify({ edits: [edit] }) + "\n```")).toEqual([edit as never]);
  for (const bad of ["", "none", "{}", '{"edits":[{"kind":"rewrite","old":"a","now":"b","said":"c"}]}', '{"edits":{}}', "{oops}"]) expect(correctionsOf(bad)).toEqual([]);
});

test("the person's terms are told", () => {
  expect(correctionsSystem(["ai-space", "codex"])).toContain("ai-space, codex");
  expect(correctionsSystem([])).not.toContain("Names this person uses");
});

test("a word for the list", async () => {
  const s = served(async () => "");
  expect(await s.call("/api/voice/terms", "POST", { term: " Voco " })).toEqual({ status: 200, ok: true, terms: ["ai-space", "Voco"] });
  expect(s.added).toEqual(["Voco"]);
  expect((await s.call("/api/voice/terms", "POST", { term: "a, b" })).status).toBe(409);
  expect((await s.call("/api/voice/terms", "POST", {})).status).toBe(400);
});

test("the file keeps everything else, comments too", () => {
  const head = "# mine\nspeech:\n  default: { asr: gpu, tts: gpu }\n  providers:\n    gpu: { kind: voice-studio }   # david\n";
  expect(addTermText(head, "Voco", {}).text).toBe(`${head}  terms: [Voco]\n`);
  const flow = `${head}  terms: [skill, Claude Code]   # wrong often\n`;
  expect(addTermText(flow, "Voco", {})).toEqual({ text: `${head}  terms: [skill, "Claude Code", Voco]   # wrong often\n`, terms: ["skill", "Claude Code", "Voco"] });
  const block = `${head}  terms:\n    - skill   # not scale\n    - codex\n`;
  expect(addTermText(block, "Voco", {}).text).toBe(`${block}    - Voco\n`);
  expect(addTermText(flow, "SKILL", {}).text).toBe(flow);
  expect(() => addTermText(flow, "a, b", {})).toThrow();
  expect(() => addTermText(flow, "x".repeat(300), {})).toThrow("at most 300");
  expect(() => addTermText(undefined, "Voco", {})).toThrow("choose a speech provider");
});
