import { describe, expect, test } from "bun:test";
import { MAX_PAYLOAD_BYTES, checkPayload, itemsOf, madeLink, readPayload } from "./payload.ts";

const status = (more: object) => ({ blocks: [{ type: "status", label: "Milk", value: "today", ...more }] });
const why = (payload: unknown): string => {
  try {
    checkPayload(payload);
  } catch (e) {
    return (e as Error).message;
  }
  return "accepted";
};

describe("a made widget's content", () => {
  test("every kind of block passes as an app's would, and reads back the same", () => {
    const payload = {
      blocks: [
        { type: "metric", label: { en: "Steps", zh: "步数" }, value: 8200, format: "compact", delta: { value: 5, format: "percent", tone: "positive" }, caption: "yesterday" },
        { type: "trend", label: "Weight", points: [{ t: "2026-12-07", v: 71.2 }, { t: "2026-12-08T07:00:00+09:00", v: null }], style: "line", decimals: 1, unit: "kg" },
        { type: "progress", label: "Pages", value: 120, max: 300 },
        { type: "gauge", label: "Air", value: 40, min: 0, max: 200, zones: [{ to: 50, tone: "positive" }, { to: 200, tone: "negative", label: "bad" }] },
        { type: "status", label: "Train", value: "on time", tone: "positive", time: "2026-12-08T09:00:00+09:00", url: "https://example.com/t", action: { id: "seen", kind: "check", label: "Seen", done: true } },
        { type: "tanks", label: "Limits", tanks: [{ label: "A", value: 3, max: 10, url: "/#/app/usage" }, { label: "B", value: null, max: 10 }] },
      ],
      asOf: "2026-12-08T00:00:00Z",
      staleAfter: 3600,
    };
    const kept = checkPayload(payload);
    expect(kept as unknown).toEqual(payload);
    expect(readPayload(JSON.stringify(kept))).toEqual(kept);
  });

  test("items are taken as they are read back, with the url and the time they do not have", () => {
    const kept = checkPayload({ items: [{ text: "Milk" }, { text: "Bread", url: "https://example.com/b", time: "2026-12-08T00:00:00Z" }] });
    expect(kept.items![0]).toEqual({ text: "Milk", url: "", time: "" });
    expect(checkPayload(readPayload(JSON.stringify(kept)))).toEqual(kept);
  });

  test("a name every object has, and a nesting without end, are refused as any other mistake", () => {
    for (const type of ["constructor", "toString", "__proto__"]) expect(why({ blocks: [{ type, label: "x", value: 1 }] })).toContain("blocks[0].type must be one of metric");
    expect(why({ blocks: [{ type: "metric", label: "x", value: 1, action: { id: "a", kind: "check", label: "x", constructor: 1 } }] })).toBe("blocks[0].action.constructor is not a field here");
    const deep: unknown = JSON.parse("[".repeat(100_000) + "]".repeat(100_000));
    expect(why({ blocks: [{ type: "metric", label: deep, value: 1 }] })).toMatch(/^blocks\[0\]\.label(\[0\])+ is nested too deeply$/);
    const words = { en: "x" };
    expect(why({ views: ["a", "b"].map((id) => ({ id, label: words, blocks: [{ type: "tanks", label: words, tanks: [{ label: words, value: 1, max: 2 }] }] })) })).toBe("accepted");
  });

  test("half a character, and one a terminal or a reader's eye obeys, are refused; a text in any language passes", () => {
    const bad = "holds a broken, control or reordering character";
    for (const c of ["\ud83d", "\x1b[31m", "\0", "\x85", "\u202e", "\u2067"]) expect(why(status({ caption: `a${c}b` }))).toBe(`blocks[0].caption ${bad}`);
    expect(why({ items: [{ text: "ok" }, { text: "\x1b]0;x\x07" }] })).toBe(`items[1].text ${bad}`);
    expect(why(status({ label: { en: "x", zh: "\udc00" } }))).toBe(`blocks[0].label.zh ${bad}`);
    for (const c of ["👨‍👩‍👧", "你好", "مرحبا", "नमस्ते", "می‌خواهم"]) expect(why(status({ caption: c }))).toBe("accepted");
    expect(why(status({ copy: "one\ttwo\r\nthree" }))).toBe("accepted");
  });

  test("what the sanitizers would drop in silence is refused by name", () => {
    const cases: [unknown, string][] = [
      [[], "the content must be a JSON object"],
      [{}, "the content needs blocks, views or items"],
      [{ blocks: [] }, "the content needs blocks, views or items"],
      [{ block: [] }, "block is not a field of the content"],
      [{ blocks: [{ type: "chart", label: "x" }] }, "blocks[0].type must be one of metric, trend"],
      [{ blocks: [{ type: "metric", value: 1 }] }, "blocks[0].label must be text of 1 to 160"],
      [{ blocks: [{ type: "metric", label: "x", value: "8" }] }, "blocks[0].value must be a number, or null"],
      [{ blocks: [{ type: "status", label: "x", value: 8 }] }, "blocks[0].value must be text"],
      [{ blocks: [{ type: "metric", label: "x", value: 1, max: 3 }] }, "blocks[0].max is not a field of a metric block"],
      [{ blocks: [{ type: "metric", label: "x", value: 1, format: "money" }] }, "blocks[0].format must be number, compact"],
      [{ blocks: [{ type: "metric", label: "x", value: 1, decimals: 1.5 }] }, "blocks[0].decimals must be a whole number"],
      [{ blocks: [{ type: "metric", label: "x", value: 1, delta: { value: 1, tone: "red" } }] }, "blocks[0].delta.tone must be positive"],
      [{ blocks: [{ type: "metric", label: "x", value: 1, delta: 3 }] }, "blocks[0].delta must be {"],
      [{ blocks: [{ type: "progress", label: "x", value: 1, max: 0 }] }, "blocks[0].max must be a number above min"],
      [{ blocks: [{ type: "gauge", label: "x", value: 1, min: 5, max: 2 }] }, "blocks[0].max must be a number above min"],
      [{ blocks: [{ type: "gauge", label: "x", value: 1, max: 2, zones: [{ to: 1, tone: "green" }] }] }, "blocks[0].zones[0]: to must be a number, tone must be positive"],
      [{ blocks: [{ type: "trend", label: "x", points: [{ t: "yesterday", v: 1 }] }] }, "blocks[0].points[0].t must be a date"],
      [{ blocks: [{ type: "trend", label: "x", points: [{ t: "2026-02-30", v: 1 }] }] }, "blocks[0].points[0].t must be a date"],
      [{ blocks: [{ type: "trend", label: "x", points: [{ t: "2026-02-03", v: "1" }] }] }, "blocks[0].points[0]"],
      [{ blocks: [{ type: "trend", label: "x", points: Array.from({ length: 91 }, () => ({ t: "2026-02-03", v: 1 })) }] }, "blocks[0].points holds at most 90"],
      [{ blocks: [{ type: "tanks", label: "x", tanks: [{ label: "a", value: "1" }] }] }, "blocks[0].tanks[0] must have a label"],
      [status({ tone: "red" }), "blocks[0].tone must be positive, negative, warning or neutral"],
      [status({ time: "2026-12-08 09:00" }), "blocks[0].time must be an instant"],
      [status({ value: "x".repeat(161) }), "blocks[0].value must be text of 1 to 160"],
      [{ blocks: Array.from({ length: 13 }, () => status({}).blocks[0]) }, "blocks holds at most 12 blocks"],
      [{ views: [{ id: "a", label: "A", blocks: status({}).blocks }] }, "views must be a list of 2 to 4"],
      [{ views: ["a", "b"].map((id) => ({ id, label: "x".repeat(161), blocks: status({}).blocks })) }, "views[0].label must be text of 1 to 160"],
      [{ views: ["a", "b"].map((id) => ({ id, label: { en: "All", nowhere_1: "x" }, blocks: status({}).blocks })) }, "views[0].label.nowhere_1 is not a field here"],
      [{ views: [{ id: "a", label: "A", blocks: status({}).blocks }, { id: "a", label: "B", blocks: status({}).blocks }] }, "the id of each view must be its own"],
      [{ views: [{ id: "a", label: "A", blocks: status({}).blocks }, { id: "b", label: "B", blocks: status({ tone: "x" }).blocks }] }, "views[1].blocks[0].tone must be"],
      [{ items: [{ text: "" }] }, "items[0].text must be text"],
      [{ items: Array.from({ length: 21 }, () => ({ text: "x" })) }, "items holds at most 20"],
      [{ ...status({}), asOf: "today" }, "asOf must be an instant"],
      [{ ...status({}), staleAfter: "1h" }, "staleAfter must be a number of seconds"],
      // JSON's 1e999 is Infinity here, and would be kept as null.
      [{ ...status({}), staleAfter: JSON.parse("1e999") as unknown }, "staleAfter must be a number of seconds"],
      [{ ...status({}), staleAfter: 1e306 }, "staleAfter must be a number of seconds"],
      [{ items: [{ text: "x" }], note: "x".repeat(MAX_PAYLOAD_BYTES) }, "the content must be at most 32 KiB"],
    ];
    for (const [payload, message] of cases) expect(why(payload)).toContain(message);
  });

  test("a check is the one control it may have", () => {
    const check = (id: string) => ({ type: "status", label: id, value: "x", action: { id, kind: "check", label: "Done" } });
    expect(why({ blocks: [check("a"), check("b")] })).toBe("accepted");
    expect(why({ blocks: [check("a"), check("a")] })).toContain("blocks[1].action.id a is there twice");
    expect(why(status({ action: { id: "go", kind: "button", label: "Go" } }))).toContain("blocks[0].action.kind must be check: nothing would answer a button");
    expect(why(status({ action: { id: "a b", kind: "check", label: "Go" } }))).toContain("blocks[0].action must be {");
    expect(why(status({ action: { id: "a", kind: "check", label: "Go", done: "yes" } }))).toContain("blocks[0].action.done must be true or false");
    expect(why({ ...status({}), actions: [{ id: "add", kind: "input", label: "Add" }] })).toContain("actions: a made widget has no buttons and no input");
  });

  test("a link leads to http(s) or to a place of the Space, and nowhere else", () => {
    expect(madeLink("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(madeLink("#/talk/ab12")).toBe("/#/talk/ab12");
    expect(madeLink("/#/app/mac%2Fnotes")).toBe("/#/app/mac%2Fnotes");
    expect(madeLink("/#/inbox")).toBe("/#/inbox");
    const no = ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "java\nscript:alert(1)", " https://example.com", "data:text/html,x", "file:///etc/passwd", "aispace://widget?id=x", "//evil.example", "/api/agents/runs", "/#/../api/x", "/#/nowhere/x", "https://user:pw@example.com/", "http://", "intent://x#Intent;end", ""];
    for (const url of no) expect(madeLink(url)).toBeNull();
    for (const url of no) expect(why(status({ url }))).toContain("blocks[0].url must be an http:// or https:// address");
    expect(why({ items: [{ text: "x", url: "tel:110" }] })).toContain("items[0].url must be");
    expect(why({ blocks: [{ type: "tanks", label: "x", tanks: [{ label: "a", value: 1, max: 2, url: "sms:1" }] }] })).toContain("blocks[0].tanks[0].url must be");
  });

  test("the list a widget gave none of says each block in a line", () => {
    const { blocks } = checkPayload({
      blocks: [
        { type: "metric", label: { zh: "步数", en: "Steps" }, value: 8200.5 },
        { type: "metric", label: "Spent", value: 12, format: "currency", currency: "EUR" },
        { type: "metric", label: "Rate", value: null },
        { type: "progress", label: "Pages", value: 120, max: 300, unit: "p" },
        { type: "progress", label: "Battery", value: 80, max: 100, format: "percent" },
        { type: "trend", label: "Weight", points: [{ t: "2026-12-07", v: 71.25 }, { t: "2026-12-08", v: null }], decimals: 1, unit: "kg" },
        { type: "gauge", label: "Air", value: 40, max: 200, display: "good" },
        { type: "status", label: "Train", value: "on time", time: "2026-12-08T09:00:00Z", url: "https://example.com/" },
        { type: "tanks", label: "Limits", tanks: [{ label: "A", value: 3, max: 10 }, { label: "B", value: null, max: 10 }] },
      ],
    });
    expect(itemsOf(blocks!).map((i) => i.text)).toEqual(["Steps · 8,200.5", "Spent · €12.00", "Rate", "Pages · 120 / 300 p", "Battery · 80%", "Weight · 71.3 kg", "Air · good", "Train · on time", "Limits · A 30%, B"]);
    expect(itemsOf(blocks!)[7]).toEqual({ text: "Train · on time", url: "https://example.com/", time: "2026-12-08T09:00:00Z" });
  });
});
