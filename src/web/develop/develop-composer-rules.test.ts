import { describe, expect, test } from "bun:test";
import { allCommands, insertFor, matchCommands, type PageState, pageCommands, whyNot } from "./develop-commands.ts";
import {
  DRAFT_IMAGE_CHARS,
  asideOf,
  commandOf,
  contextFill,
  decodeDraft,
  decodeReport,
  decodeSent,
  dueQueues,
  closeEdit,
  editItem,
  encodeDraft,
  mentionText,
  moveItem,
  nextOfQueue,
  promptHistory,
  readEvent,
  readUsage,
  removeItem,
  replaceToken,
  ringDash,
  shortCount,
  tokenAt,
  walkHistory,
  walksHistory,
} from "./develop-composer-rules.ts";

describe("the token under the caret", () => {
  test("@ where a word starts, / only as the first word", () => {
    expect(tokenAt("look at @src/ap", 15)).toEqual({ kind: "@", query: "src/ap", start: 8, end: 15 });
    expect(tokenAt("@", 1)).toEqual({ kind: "@", query: "", start: 0, end: 1 });
    expect(tokenAt("mail me@host.com", 16)).toBeNull();
    expect(tokenAt("/comp", 5)).toEqual({ kind: "/", query: "comp", start: 0, end: 5 });
    expect(tokenAt("see /comp", 9)).toBeNull();
    expect(tokenAt("/compact now", 12)).toBeNull();
    expect(tokenAt("@a b", 4)).toBeNull();
  });

  test("the token runs on to the end of its word", () => {
    expect(tokenAt("@srcXYZ rest", 4)).toEqual({ kind: "@", query: "src", start: 0, end: 7 });
  });

  test("@ straight after Chinese, whose words have no spaces; a pick leaves the Chinese that goes on after it", () => {
    const at = (text: string) => tokenAt(text, text.length)?.query;
    expect(["看下@src/web", "（@src", "看，@src", "ファイル@a", "파일@a", "(@src"].map(at)).toEqual(["src/web", "src", "src", "a", "a", "src"]);
    expect(["react@19", "me@host.com", "看下react@19", "看下/comp"].map(at)).toEqual([undefined, undefined, undefined, undefined]);
    expect(at("看@src，还有@lib")).toBe("lib");
    expect(at("@types/react@19")).toBe("types/react@19");
    expect(tokenAt("看下@srcXY这个文件", 6)).toEqual({ kind: "@", query: "src", start: 2, end: 8 });
  });

  test("a mention: a plain relative path, a directory with /, backticks around white space", () => {
    expect(mentionText("src/api.ts", false)).toBe("src/api.ts");
    expect(mentionText("src/web", true)).toBe("src/web/");
    expect(mentionText("docs/my notes.md", false)).toBe("`docs/my notes.md`");
  });

  test("a pick replaces the token, adds one space, and puts the caret after it; several mentions", () => {
    const one = replaceToken("fix @ap please", { start: 4, end: 7 }, "src/api.ts");
    expect(one).toEqual({ text: "fix src/api.ts please", caret: 15 });
    const two = replaceToken(`${one.text} and @web`, { start: one.text.length + 5, end: one.text.length + 9 }, "src/web/");
    expect(two.text).toBe("fix src/api.ts please and src/web/ ");
    expect(two.caret).toBe(two.text.length);
  });
});

describe("earlier prompts", () => {
  const prompts = promptHistory(["first", "second", "first"], ["third", ""]);

  test("oldest first, each once at its newest place", () => {
    expect(prompts).toEqual(["second", "first", "third"]);
    expect(promptHistory([], Array.from({ length: 5 }, (_, i) => `p${i}`), 3)).toEqual(["p2", "p3", "p4"]);
    // A prompt sent here that the transcript holds keeps the transcript's place: a review sent from
    // Changes after it is newer, though this page's sent list does not name it.
    expect(promptHistory(["  a {\n    b\n  }\n"], ["  a {\n    b\n  }"])).toEqual(["  a {\n    b\n  }"]);
    expect(promptHistory(["work", "Review of this session's changes"], ["work"])).toEqual(["work", "Review of this session's changes"]);
  });

  test("↑ goes back, ↓ forward and back to the person's own words", () => {
    let walk = { index: -1, draft: "" };
    const up1 = walkHistory(prompts, walk, "", "up")!;
    expect(up1.text).toBe("third");
    walk = up1.walk;
    const up2 = walkHistory(prompts, walk, up1.text, "up")!;
    expect(up2.text).toBe("first");
    const up3 = walkHistory(prompts, up2.walk, up2.text, "up")!;
    expect(up3.text).toBe("second");
    expect(walkHistory(prompts, up3.walk, up3.text, "up")).toBeNull();
    const down = walkHistory(prompts, up3.walk, up3.text, "down")!;
    expect(down.text).toBe("first");
    const back = walkHistory(prompts, { index: 0, draft: "half typed" }, "third", "down")!;
    expect(back).toEqual({ walk: { index: -1, draft: "half typed" }, text: "half typed" });
    expect(walkHistory(prompts, { index: -1, draft: "" }, "", "down")).toBeNull();
    expect(walkHistory([], { index: -1, draft: "" }, "", "up")).toBeNull();
  });

  test("↑ walks only from an empty box or a prompt it put there unchanged", () => {
    expect(walksHistory("", { index: -1, draft: "" }, prompts)).toBe(true);
    expect(walksHistory("typed", { index: -1, draft: "" }, prompts)).toBe(false);
    expect(walksHistory("third", { index: 0, draft: "" }, prompts)).toBe(true);
    expect(walksHistory("third, edited", { index: 0, draft: "" }, prompts)).toBe(false);
  });
});

describe("the queue", () => {
  const q: { message: string; images: object[]; editing?: string }[] = [
    { message: "a", images: [] },
    { message: "b", images: [] },
    { message: "c", images: [{}] },
  ];
  test("move, clamped; remove; edit; an emptied message goes", () => {
    const edited = (i: number, words: string, keep = true) => closeEdit(editItem(q, i, words), keep);
    expect(moveItem(q, 0, 1).map((x) => x.message)).toEqual(["b", "a", "c"]);
    expect(moveItem(q, 2, -5).map((x) => x.message)).toEqual(["c", "a", "b"]);
    expect(moveItem(q, 2, 1)).toBe(q);
    expect(moveItem(q, 7, 1)).toBe(q);
    expect(removeItem(q, 1).map((x) => x.message)).toEqual(["a", "c"]);
    expect(edited(0, "A").map((x) => x.message)).toEqual(["A", "b", "c"]);
    expect(edited(1, "  ").map((x) => x.message)).toEqual(["a", "c"]);
    // A picture keeps a message whose words were taken out.
    expect(edited(2, "").map((x) => x.message)).toEqual(["a", "b", ""]);
    expect(edited(0, "A", false)).toEqual(q);
    // The queue moved under it: the edit is still that message's.
    expect(closeEdit(editItem(q, 1, "B").slice(1), true).map((x) => x.message)).toEqual(["B", "c"]);
  });

  test("every session whose turn ended sends its queue, the open one or not; a refused one waits", () => {
    const s = (id: number, state: "working" | "needs-you" | "done" | "failed", more: object = {}) => ({ id, state, runId: `r${id}`, missing: false, ...more });
    const list = [s(1, "done"), s(2, "working"), s(3, "needs-you"), s(4, "failed"), s(5, "done", { missing: true }), s(6, "done", { cli: { open: true } }), s(7, "done")];
    const queues = { 1: q, 2: q, 3: q, 4: q, 5: q, 6: q, 7: [] };
    expect(dueQueues(list, queues, new Map()).map((x) => x.id)).toEqual([1, 4]);
    // Refused after run r1: not again until another run of the session ended.
    expect(dueQueues(list, queues, new Map([[1, "r1"]])).map((x) => x.id)).toEqual([4]);
    expect(dueQueues(list, queues, new Map([[1, "r0"]])).map((x) => x.id)).toEqual([1, 4]);
    expect(dueQueues(list, { ...queues, 1: editItem(q, 2, "") }, new Map()).map((x) => x.id)).toEqual([4]);
  });

  test("the queue goes as one turn, as far as one message can carry its pictures; the rest waits whole", () => {
    const image = (name: string, bytes = 3) => ({ name, mediaType: "image/png", data: "A".repeat((bytes / 3) * 4) });
    const [a, b, c] = [{ message: "a", images: ["1", "2", "3"].map((n) => image(n)) }, { message: "", images: [image("4")] }, { message: "c", images: [image("5"), image("6")] }];
    expect(nextOfQueue([a, b, c])).toEqual({ turn: { message: "a", images: [...a.images, ...b.images] }, rest: [c] });
    expect(nextOfQueue([c, b, { message: "d", images: [] }])).toEqual({ turn: { message: "c\n\nd", images: [...c.images, ...b.images] }, rest: [] });
    // Under four, but more than the 10 MB a message may weigh.
    const big = (message: string) => ({ message, images: [image(message, 4.5 * 1024 * 1024)] });
    expect(nextOfQueue([big("x"), big("y"), big("z")]).rest).toEqual([big("z")]);
  });
});

describe("the context ring", () => {
  const assistant = { type: "assistant", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 2, cache_creation_input_tokens: 776, cache_read_input_tokens: 46078, output_tokens: 3 } }, parent_tool_use_id: null };
  const result = { type: "result", modelUsage: { "claude-haiku-5": { contextWindow: 200000 }, "claude-sonnet-5-5": { contextWindow: 1000000 } } };

  test("tokens from the newest top-level call, the window from the result for that model", () => {
    let r = readUsage({}, assistant);
    expect(r).toEqual({ contextTokens: 46859, model: "claude-sonnet-5-5" });
    r = readUsage(r, result);
    expect(r.contextWindow).toBe(1000000);
    // A sub-agent's call is not the conversation's context.
    expect(readUsage(r, { ...assistant, parent_tool_use_id: "toolu_1", message: { usage: { input_tokens: 9 } } })).toBe(r);
    expect(readUsage(r, { type: "system", subtype: "compact_boundary" })).toEqual({ contextWindow: 1000000, model: "claude-sonnet-5-5" });
    expect(readUsage({}, { type: "result", is_error: false })).toEqual({});
    expect(readUsage({}, { type: "assistant", message: { content: [] } })).toEqual({});
  });

  test("Codex: the context while its turn runs and on its result line; no window named, no ring", () => {
    // As codex-live writes them from `thread/tokenUsage/updated` (its `last.totalTokens` and `modelContextWindow`).
    let r = readUsage({}, { type: "system", subtype: "context_usage", tokens: 1050, window: 258000 });
    expect(r).toEqual({ contextTokens: 1050, contextWindow: 258000 });
    expect(contextFill(r.contextTokens, r.contextWindow)?.ratio).toBeCloseTo(1050 / 258000, 6);
    r = readUsage(r, { type: "result", is_error: false, usage: { input_tokens: 400 }, context: { tokens: 2100, window: 258000 } });
    expect(r).toEqual({ contextTokens: 2100, contextWindow: 258000 });
    // A Codex that names no window: the tokens alone, and the ring stays hidden.
    const unknown = readUsage({}, { type: "system", subtype: "context_usage", tokens: 900 });
    expect(unknown).toEqual({ contextTokens: 900 });
    expect(contextFill(unknown.contextTokens, unknown.contextWindow)).toBeNull();
    expect(readUsage({}, { type: "system", subtype: "context_usage" })).toEqual({});
  });

  test("the commands event and the usage, read into one report", () => {
    let r = readEvent({ commands: null }, { type: "commands", commands: [{ name: "compact", description: "Compact" }, { bad: 1 }] });
    expect(r.commands).toEqual([{ name: "compact", description: "Compact", argumentHint: "" }]);
    r = readEvent(r, assistant);
    expect(r.contextTokens).toBe(46859);
    expect(r.commands).toHaveLength(1);
  });

  test("the fill: nothing unless both are known; levels at 70% and 90%", () => {
    expect(contextFill(undefined, 1000)).toBeNull();
    expect(contextFill(10, undefined)).toBeNull();
    expect(contextFill(500, 1000)).toEqual({ used: 500, window: 1000, left: 500, ratio: 0.5, level: "ok" });
    expect(contextFill(700, 1000)!.level).toBe("high");
    expect(contextFill(1200, 1000)).toEqual({ used: 1200, window: 1000, left: 0, ratio: 1, level: "full" });
  });

  test("the dash and the short counts", () => {
    const c = 2 * Math.PI * 10;
    expect(ringDash(0.25, 10)).toBe(`${(c / 4).toFixed(2)} ${((3 * c) / 4).toFixed(2)}`);
    expect(ringDash(2, 10)).toBe(`${c.toFixed(2)} 0.00`);
    expect([shortCount(950), shortCount(46859), shortCount(153000), shortCount(1000000), shortCount(1500000)]).toEqual(["950", "46.9k", "153k", "1M", "1.5M"]);
  });
});

describe("drafts and what is kept per session", () => {
  const image = { name: "a.png", mediaType: "image/png", data: "AAAA" };
  test("words and small pictures are kept; large ones only counted", () => {
    expect(encodeDraft({ text: "", images: [], lostImages: 0 })).toBeNull();
    expect(decodeDraft(encodeDraft({ text: "hi", images: [image], lostImages: 0 }))).toEqual({ text: "hi", images: [image], lostImages: 0 });
    const big = { ...image, data: "A".repeat(DRAFT_IMAGE_CHARS + 1) };
    expect(decodeDraft(encodeDraft({ text: "hi", images: [big, image], lostImages: 0 }))).toEqual({ text: "hi", images: [], lostImages: 2 });
    expect(decodeDraft(encodeDraft({ text: "", images: [], lostImages: 1 }))).toEqual({ text: "", images: [], lostImages: 1 });
  });

  test("anything else reads as nothing", () => {
    for (const raw of [null, "", "{", "[]", '{"text":3}', '{"text":"x","images":[{"data":1}]}']) expect(decodeDraft(raw)).toEqual({ text: "", images: [], lostImages: 0 });
    expect(decodeSent('["a","b"]')).toEqual(["a", "b"]);
    expect(decodeSent('[1]')).toEqual([]);
    expect(decodeReport('{"commands":[{"name":"compact","description":"","argumentHint":""}],"contextTokens":5,"contextWindow":10}')).toEqual({ commands: [{ name: "compact", description: "", argumentHint: "" }], contextTokens: 5, contextWindow: 10 });
    expect(decodeReport('{"commands":"x"}')).toEqual({ commands: null });
  });
});

describe("the / list", () => {
  const runtime = [
    { name: "compact", description: "Clear conversation history but keep a summary", argumentHint: "<instructions>" },
    { name: "model", description: "Set the model", argumentHint: "" },
    { name: "review", description: "Review a pull request", argumentHint: "" },
    { name: "release", description: "Cut a release (project)", argumentHint: "" },
  ];
  const skills = [
    { name: "release", description: "Cut a release", file: ".claude/skills/release/SKILL.md" },
    { name: "deploy", description: "Ship it", file: ".claude/skills/deploy/SKILL.md" },
  ];
  const state: PageState = { running: false, queued: 0, features: { plan: true, effort: true, steer: true, fork: true, compact: true, aside: true }, canNew: true, canFork: true, canAside: true, begun: true, runtime };

  test("the page's commands, as the moment allows", () => {
    expect(pageCommands(state).map((c) => c.name)).toEqual(["new", "fork", "btw", "compact", "model", "effort", "permission", "plan"]);
    const running = pageCommands({ ...state, running: true, queued: 2 });
    expect(running.map((c) => c.name)).toEqual(["new", "fork", "btw", "compact", "clear-queue", "stop", "model", "effort", "permission", "plan"]);
    // While a turn runs it waits in the queue; a side question does not wait at all.
    expect(running.find((c) => c.name === "compact")).toEqual({ kind: "page", name: "compact" });
    expect(running.find((c) => c.name === "btw")).toEqual({ kind: "page", name: "btw" });
    expect(running.find((c) => c.name === "fork")).toMatchObject({ why: "running" });
    // Codex: no effort; what it can do is known without it having reported a command.
    const codex = pageCommands({ ...state, features: { plan: true, effort: false, steer: true, fork: true, compact: true, aside: true }, runtime: null, canFork: false });
    expect(codex.map((c) => c.name)).toEqual(["new", "btw", "compact", "model", "permission", "plan"]);
    const dsh = pageCommands({ ...state, features: { plan: false, effort: false, steer: false, fork: false, compact: false, aside: false } });
    expect(dsh.find((c) => c.name === "fork")).toMatchObject({ why: "noFork" });
    expect(dsh.find((c) => c.name === "plan")).toMatchObject({ why: "noPlan" });
    expect(dsh.some((c) => c.name === "compact" || c.name === "btw")).toBe(false);
  });

  test("compact and a side question need a conversation, and a runtime that can", () => {
    expect([whyNot(state, "compact"), whyNot(state, "btw")]).toEqual([undefined, undefined]);
    expect([whyNot({ ...state, begun: false }, "compact"), whyNot({ ...state, begun: false }, "btw")]).toEqual(["notBegun", "notBegun"]);
    // A Space too old to tell what its runtimes can: what the runtime reported counts.
    const { features: _, ...old } = state;
    expect([whyNot(old, "compact"), whyNot(old, "btw"), whyNot({ ...old, runtime: null }, "compact")]).toEqual([undefined, "noAside", "noCompact"]);
  });

  test("what is a command and what is a message", () => {
    expect(["/compact", " /compact keep x", "/Compact\nkeep"].map(commandOf)).toEqual(["compact", "compact", "compact"]);
    expect(["/compacted", "please /compact", "compact"].map(commandOf)).toEqual([null, null, null]);
    expect(["/btw why?", "/side  two\nlines", "/btw", "/btwhy", "by the way"].map(asideOf)).toEqual(["why?", "two\nlines", "", null, null]);
  });

  test("a queue goes message by message around a command", () => {
    const q = ["a", "b", "/compact", "c"].map((message) => ({ message, images: [] }));
    const one = nextOfQueue(q);
    expect([one.turn.message, one.rest.length]).toEqual(["a\n\nb", 2]);
    const two = nextOfQueue(one.rest);
    expect([two.turn.message, two.rest.map((x) => x.message)]).toEqual(["/compact", ["c"]]);
    expect(nextOfQueue(two.rest)).toEqual({ turn: q[3]!, rest: [] });
  });

  test("merged: the page's name wins, the runtime's skills before the same skill read from disk", () => {
    const all = allCommands(state, skills);
    expect(all.filter((c) => c.kind === "runtime").map((c) => c.name)).toEqual(["review", "release"]);
    expect(all.filter((c) => c.kind === "skill").map((c) => c.name)).toEqual(["deploy"]);
    // Before the runtime reported anything, the project's skills come from disk.
    expect(allCommands({ ...state, runtime: null }, skills).filter((c) => c.kind === "skill").map((c) => c.name)).toEqual(["release", "deploy"]);
  });

  test("matched by name, then word, then inside, then description", () => {
    const all = allCommands(state, skills);
    expect(matchCommands(all, "/re").map((c) => c.name)).toEqual(["release", "review"]);
    expect(matchCommands(allCommands({ ...state, queued: 1 }, skills), "queue").map((c) => c.name)).toEqual(["clear-queue"]);
    expect(matchCommands(all, "mod").map((c) => c.kind)).toEqual(["page"]);
    expect(matchCommands(all, "pull").map((c) => c.name)).toEqual(["review"]);
    expect(matchCommands(all, "").length).toBe(all.length);
    expect(matchCommands(all, "zzz")).toEqual([]);
  });

  test("what a pick inserts: /name for Claude Code; a sentence naming the file elsewhere", () => {
    expect(insertFor({ kind: "runtime", name: "review", description: "", argumentHint: "" }, "claude-code")).toBe("/review ");
    expect(insertFor({ kind: "skill", ...skills[1]! }, "claude-code")).toBe("/deploy ");
    expect(insertFor({ kind: "skill", ...skills[1]! }, "space-harness")).toBe("/deploy ");
    expect(insertFor({ kind: "skill", ...skills[1]! }, "codex-cli")).toBe("Follow the skill in .claude/skills/deploy/SKILL.md: ");
  });
});
