import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact, redactTyped, SessionTrace, TRACE_FILES_KEPT, TRACE_MEMORY, TRACE_RESULT_CHARS, traceFiles, traceResult } from "./trace.ts";

test("typed text is replaced by its length; other lines stay", () => {
  expect(redactTyped('click 10 20\ntype "hello \\"you\\""\nkey enter')).toBe("click 10 20\ntype <13 chars>\nkey enter");
  expect(redactTyped('  type "a"')).toBe("  type <1 chars>");
  expect(redactTyped('replace "pa55"')).toBe("replace <4 chars>");
  expect(redact({ ok: true, typed: { wanted: "pa55", got: "pa5", match: false } })).toEqual({ ok: true, typed: { wanted: "<4 chars>", got: "<3 chars>", match: false } });
  expect(redactTyped("typed nothing")).toBe("typed nothing");
  expect(redact({ ref: "@s1:e2", action: "setValue", value: "pa55" })).toEqual({ ref: "@s1:e2", action: "setValue", value: "<4 chars>" });
  expect(redact({ action: "press", value: "kept" })).toEqual({ action: "press", value: "kept" });
  expect(redact([{ commands: 'type "x"' }])).toEqual([{ commands: "type <1 chars>" }]);
});

test("a result is cut", () => {
  expect(traceResult({ a: "x".repeat(2000) }).length).toBe(TRACE_RESULT_CHARS + 1);
  expect(traceResult(undefined)).toBe("undefined");
});

test("memory keeps the newest events", () => {
  let t = 0;
  const tr = new SessionTrace(() => t);
  for (let i = 0; i < TRACE_MEMORY + 10; i++) {
    t++;
    tr.add("x", { i });
  }
  expect(tr.events).toHaveLength(TRACE_MEMORY);
  expect(tr.events[0]!.i).toBe(10);
});

test("trace files: one per session, the newest kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ld-trace-"));
  for (let i = 0; i < TRACE_FILES_KEPT + 5; i++) {
    const f = join(dir, `old${i}.jsonl`);
    writeFileSync(f, "{}\n");
    utimesSync(f, new Date(1_000_000 + i * 1000), new Date(1_000_000 + i * 1000));
  }
  writeFileSync(join(dir, "notes.txt"), "kept");
  const sink = traceFiles(dir)("ld/1")!;
  let t = 0;
  const tr = new SessionTrace(() => t, sink);
  tr.add("start");
  t = 5;
  tr.end({ reason: "stop" });
  await Bun.sleep(20);
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  expect(files).toHaveLength(TRACE_FILES_KEPT);
  expect(files).toContain("ld_1.jsonl");
  // The oldest went.
  expect(files).not.toContain("old0.jsonl");
  expect(files).toContain(`old${TRACE_FILES_KEPT + 4}.jsonl`);
  expect(readdirSync(dir)).toContain("notes.txt");
  const lines = readFileSync(join(dir, "ld_1.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines).toEqual([
    { t: 0, ev: "start" },
    { t: 5, ev: "end", reason: "stop" },
  ]);
});
