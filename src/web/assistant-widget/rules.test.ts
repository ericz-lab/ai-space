import { describe, expect, test } from "bun:test";
import {
  anchorFor, askWithin, attachOf, baseFor, carriedParts, chatBody, checkImages, chipModel, defaultAnchor, draftKey, localizeConfig,
  pageMoved, parseConfig, parseOptions, readContext, spliceDictation, startsOver, withoutSent,
} from "./rules.ts";

const options = parseOptions({
  ok: true,
  machines: [
    { machine: "david", name: "david", local: false, online: false, reason: "connect ECONNREFUSED", runtime: "codex", default: { runtime: "codex", source: "default" }, models: [{ value: "codex/basic", runtime: "codex", tier: "basic", model: "gpt-6-luna", images: true }] },
    { machine: "", name: "mac", local: true, online: true, runtime: "claude", default: { runtime: "claude", model: "claude/advanced", source: "manifest" }, models: [
      { value: "claude/advanced", runtime: "claude", tier: "advanced", model: "opus", images: true },
      { value: "codex/basic", runtime: "codex", tier: "basic", model: "gpt-6-luna", images: false },
      { value: "agy/basic", runtime: "agy", tier: "basic", model: "flash", images: false, unavailable: "signed-out" },
    ] },
  ],
  choice: null,
  effective: { machine: "", runtime: "claude", model: "", source: "manifest" },
})!;

describe("config", () => {
  test("off, signed out or malformed: nothing", () => {
    expect(parseConfig({ ok: true, enabled: false, app: "notes", reason: "sign-in" })).toBeNull();
    expect(parseConfig({ ok: true, enabled: true })).toBeNull();
    expect(parseConfig("nope")).toBeNull();
  });
  test("the server's shape: app as a name, agent with i18n, presets fill the box unless send", () => {
    const c = parseConfig({ ok: true, enabled: true, app: "notes", agent: { id: "notes/writer", name: "writer", title: "Writer", avatar: "/_space/assistant/avatar", i18n: { zh: { title: "写手" } } }, placement: "launcher", presets: [{ label: "Sum", prompt: "Summarize", i18n: { zh: { label: "总结" } } }, { label: "", prompt: "x" }], permission: "default", speech: { live: { available: true }, transcribe: { available: false, reason: "none" } } })!;
    expect(c.app.name).toBe("notes");
    expect(c.agent).toMatchObject({ id: "notes/writer", avatar: "/_space/assistant/avatar" });
    expect(c.presets).toHaveLength(1);
    expect(c.presets[0]!.send).toBe(false);
    expect(c.speech.transcribe).toEqual({ available: false, reason: "none" });
    expect(localizeConfig(c, "zh")).toEqual({ title: "写手", presets: [{ label: "总结", prompt: "Summarize", send: false }] });
    expect(localizeConfig(c, "en").title).toBe("Writer");
  });
  test("placement other than inline is the launcher", () => {
    expect(parseConfig({ ok: true, enabled: true, app: "a", placement: "weird" })!.placement).toBe("launcher");
    expect(parseConfig({ ok: true, enabled: true, app: "a", placement: "inline" })!.placement).toBe("inline");
  });
});

describe("page context", () => {
  test("no context(): the page title; an answer without summary gets the title", () => {
    expect(readContext(undefined, "Weekly report").anchor).toEqual({ summary: "Weekly report" });
    expect(readContext({ items: [{ kind: "note", id: 1, title: "A" }, { title: "no id" }] }, "T").anchor).toEqual({ summary: "T", items: [{ kind: "note", id: 1, title: "A" }] });
    expect(defaultAnchor("  ").summary).toBe("Untitled page");
  });
  test("the selection is offered apart, never in the anchor", () => {
    const r = readContext({ summary: "S", selection: "  three lines  " }, "T");
    expect(r.anchor).toEqual({ summary: "S" });
    expect(r.selection).toBe("three lines");
  });
  test("an answer that is not an object throws (the turn is not sent)", () => {
    expect(() => readContext("text", "T")).toThrow();
  });
  test("another machine gets only the summary", () => {
    const a = { summary: "Notes · Weekly", items: [{ kind: "note", id: 12, title: "Weekly" }], view: { name: "all" } };
    expect(anchorFor(a, true)).toEqual({ summary: "Notes · Weekly" });
    expect(anchorFor(a, false)).toBe(a);
  });
  test("the page moved: another summary or other items", () => {
    const a = { summary: "S", items: [{ kind: "note", id: 1, title: "A" }] };
    expect(pageMoved(a, { ...a })).toBe(false);
    expect(pageMoved(a, { summary: "S", items: [{ kind: "note", id: 2, title: "A" }] })).toBe(true);
    expect(pageMoved(a, { summary: "T" })).toBe(true);
    expect(pageMoved(null, a)).toBe(false);
  });
  test("attach: the current items (3 at most), else the page by its summary", () => {
    const items = [1, 2, 3, 4].map((id) => ({ kind: "note", id, title: `n${id}` }));
    expect(attachOf({ summary: "S", items }).items).toHaveLength(3);
    expect(attachOf({ summary: "Board" })).toEqual({ items: [{ kind: "page", id: "Board", title: "Board" }] });
  });
  test("what a message carried", () => {
    expect(carriedParts({ context: true, attached: { items: [{ kind: "n", id: 1, title: "" }], selection: "x" } })).toEqual(["context", "items", "selection"]);
    expect(carriedParts({ attached: null })).toEqual([]);
  });
});

describe("the chat request", () => {
  test("first turn: context, no session; later: the session, no context", () => {
    const ctx = { summary: "S" };
    expect(chatBody({ message: "hi", context: ctx }, null, "")).toEqual({ message: "hi", context: ctx, interactive: true });
    expect(chatBody({ message: "hi", context: ctx }, "sid-1", "claude/basic")).toEqual({ message: "hi", sessionId: "sid-1", model: "claude/basic", interactive: true });
  });
  test("only keys the Space's routes take", () => {
    const body = chatBody({ message: "m", images: [{ name: "a.png", mediaType: "image/png", data: "AA==" }], attach: { selection: "x" } }, null, "m/x");
    for (const k of Object.keys(body)) expect(["message", "sessionId", "fork", "model", "effort", "interactive", "context", "attach", "images"]).toContain(k);
    expect(chatBody({ message: "m", attach: {} }, null, "")).not.toHaveProperty("attach");
  });
  test("every call names its machine, this one too", () => {
    expect(baseFor("")).toBe("/_space/assistant?machine=");
    expect(baseFor("da vid")).toBe("/_space/assistant?machine=da%20vid");
  });
  test("drafts are kept per app and scope", () => {
    expect(draftKey("notes")).toBe("space-assistant.draft.notes");
    expect(draftKey("notes", "note:12")).toBe("space-assistant.draft.notes.note:12");
  });
});

describe("images", () => {
  const png = (name: string, size: number) => ({ name, type: "image/png", size });
  test("4 at most, 5 MiB each, 10 MiB together, the four types", () => {
    expect(checkImages([png("a", 10)], [])).toBeNull();
    expect(checkImages([png("a", 10), png("b", 10)], [{ bytes: 1 }, { bytes: 1 }, { bytes: 1 }])).toEqual({ problem: "count" });
    expect(checkImages([png("big", 5 * 1024 * 1024 + 1)], [])).toEqual({ problem: "size", name: "big" });
    expect(checkImages([{ name: "x.svg", type: "image/svg+xml", size: 10 }], [])).toEqual({ problem: "type", name: "x.svg" });
    expect(checkImages([png("c", 4 * 1024 * 1024)], [{ bytes: 4 * 1024 * 1024 }, { bytes: 3 * 1024 * 1024 }])).toEqual({ problem: "total" });
  });
});

describe("the chip and its menu", () => {
  const chip = chipModel(options);
  test("this machine first, the default first, the pick selected", () => {
    expect(chip.groups.map((g) => g.machine)).toEqual(["", "david"]);
    const mac = chip.groups[0]!;
    expect(mac.items[0]).toMatchObject({ isDefault: true, model: "", selected: true, images: true, label: { runtime: "claude", tier: "advanced", model: "opus" } });
    expect(mac.items.find((i) => i.model === "agy/basic")).toMatchObject({ disabled: true, note: "signed-out" });
    expect(mac.items.find((i) => i.model === "codex/basic")?.images).toBe(false);
  });
  test("the chip says machine · runtime · tier", () => {
    expect([chip.machine, chip.runtime, chip.tier]).toEqual(["mac", "claude", "advanced"]);
    expect(chip.remote).toBe(false);
  });
  test("an offline machine keeps its reason; a peer's default says nothing of images", () => {
    const david = chip.groups[1]!;
    expect(david).toMatchObject({ online: false, reason: "connect ECONNREFUSED" });
    expect(david.items[0]!.images).toBeNull();
  });
  test("a pick on another machine is remote; a model without images says so", () => {
    const o = { ...options, effective: { machine: "", runtime: "codex", model: "codex/basic", source: "choice" } };
    expect(chipModel(o).images).toBe(false);
    const r = chipModel({ ...options, effective: { machine: "david", runtime: "codex", model: "", source: "choice" } });
    expect(r.remote).toBe(true);
    expect(r.machine).toBe("david");
  });
  test("a model of the machine's gateway goes by its own name and vendor", () => {
    const value = "model_gateway/router/deepseek/deepseek-chat";
    const o = parseOptions({ ok: true, machines: [{ machine: "", name: "mac", runtime: "claude", default: { runtime: "claude" }, models: [], gateway: { models: [{ value, model: "router/deepseek/deepseek-chat", vendor: "Router" }] } }], choice: null, effective: { machine: "", runtime: "model_gateway", model: value, source: "choice" } })!;
    const c = chipModel(o);
    expect([c.model, c.tier, c.images]).toEqual(["deepseek/deepseek-chat", "", true]);
    expect(c.groups[0]!.items[1]).toMatchObject({ model: value, selected: true, label: { vendor: "Router", tier: "", model: "deepseek/deepseek-chat" } });
  });
  test("another machine or runtime starts a new conversation; another tier does not", () => {
    expect(startsOver({ machine: "", runtime: "claude" }, { machine: "", runtime: "claude" })).toBe(false);
    expect(startsOver({ machine: "", runtime: "claude" }, { machine: "", runtime: "codex" })).toBe(true);
    expect(startsOver({ machine: "", runtime: "claude" }, { machine: "david", runtime: "claude" })).toBe(true);
  });
  test("an answer that is not options is null", () => {
    expect(parseOptions({ ok: false, error: "x" })).toBeNull();
  });
});

describe("dictation into the box", () => {
  test("at the caret, a space between Latin words, the caret after it", () => {
    expect(spliceDictation("Hello", "big world", "!")).toEqual({ text: "Hello big world !", caret: 15 });
    expect(spliceDictation("Hello ", "world", "")).toEqual({ text: "Hello world", caret: 11 });
    expect(spliceDictation("", "hi", "")).toEqual({ text: "hi", caret: 2 });
  });
  test("Chinese joins as it is", () => {
    expect(spliceDictation("今天", "天气不错", "。")).toEqual({ text: "今天天气不错。", caret: 6 });
  });
  test("a partial replaces itself: each update starts from the same before and after", () => {
    const before = "Note: ";
    const after = " end";
    expect(spliceDictation(before, "hel", after).text).toBe("Note: hel end");
    expect(spliceDictation(before, "hello there", after).text).toBe("Note: hello there end");
    expect(spliceDictation(before, "", after)).toEqual({ text: "Note:  end", caret: 6 });
  });
});

test("a page that ignores the signal does not hold the box for good", async () => {
  let told = false;
  const deaf = askWithin((signal) => new Promise<never>(() => signal.addEventListener("abort", () => (told = true))), 5, "too slow");
  await expect(deaf).rejects.toThrow("too slow");
  expect(told).toBe(true);
  expect(await askWithin(() => "here", 1000, "too slow")).toBe("here");
  await expect(askWithin(() => { throw new Error("no page"); }, 1000, "too slow")).rejects.toThrow("no page");
});

test("only what was sent leaves the box", () => {
  expect(withoutSent("fix it", "fix it")).toBe("");
  expect(withoutSent("fix it and the footer", "fix it")).toBe("and the footer");
  expect(withoutSent("another thought", "fix it")).toBe("another thought");
});
