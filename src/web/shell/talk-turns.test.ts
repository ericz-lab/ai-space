import { describe, expect, test } from "bun:test";
import { framed } from "../../space/messengers/text.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { type DevStep, type DevTurn, LiveTurn, turnsBeforeRun } from "../develop/develop-turns.ts";
import { type Kept, askWords, bareCommand, cleanFor, deniedTools, isTurnOf, keptAt, keptIn, layTurn, layTurns, mergeChildren, personText, placeChildren, refusedCalls, showLines, splitAtRuns, startOfRun, touchedApps, turnOfMessage, withEnded, withPictures } from "./talk-turns.ts";

const C1 = "component:0b9d5a10-0000-4000-8000-000000000001";
let n = 0;
const text = (t: string, live = false): DevStep => ({ kind: "text", id: `x${++n}`, text: t, live });
const tool = (name: string, input: Record<string, unknown>, output = "", state: "completed" | "failed" = "completed"): DevStep => ({ kind: "tool", id: `c${++n}`, name, input, output, state, children: [] });
const turn = (person: string | null, steps: DevStep[], over: Partial<DevTurn> = {}): DevTurn => ({ id: `turn${++n}`, person, steps, end: "done", ...over });
const steer = (t: string): DevStep => ({ kind: "steer", id: `s${++n}`, text: t });
/** What stands on its own, in order, and with `lines` the lines for the work too: how many steps are behind each. */
const kinds = (t: DevTurn, lines = false) => layTurn(t).blocks.flatMap((b) => (b.kind === "text" ? b.text : b.kind === "work" ? (lines ? `work ${b.steps.length}` : []) : b.kind));

describe("a turn as the shell draws it", () => {
  test("what was said on the way and the calls fold into the work; the closing words stay", () => {
    const l = layTurn(turn("go", [text("Let me look."), tool("Read", { file_path: "/a.ts" }), text("Found it."), text("Done.")]));
    expect(l.work.map((s) => s.kind)).toEqual(["text", "tool"]);
    expect(kinds(l.turn, true)).toEqual(["work 2", "Found it.", "Done."]);
  });

  test("a turn that ended on a call still says the last thing it said", () => {
    expect(kinds(turn("go", [text("Building now."), tool("Bash", { command: "make" })]))).toEqual(["Building now."]);
  });

  test("a running turn shows its newest words only", () => {
    expect(kinds(turn("go", [text("First."), tool("Bash", { command: "ls" }), text("Second.", true)], { end: "running" }))).toEqual(["Second."]);
  });

  test("words somebody reads stay as the next ones come, under their name; the calls between go into the line", () => {
    const ls = () => tool("Bash", { command: "ls" });
    const steps = [text("Old."), ls(), text("Read here.")];
    const at = turn("go", steps, { end: "running" });
    const kept = keptAt(at, (x) => x);
    const more = [...steps, ls(), text("Next."), ls(), text("Newest.", true)];
    const shown = (t: DevTurn, from?: Kept) => layTurn(t, undefined, from).blocks.map((b) => (b.kind === "text" ? `${b.id} ${b.text}` : b.kind === "work" ? `work ${b.steps.length}` : b.kind));
    expect(shown(at)).toEqual(["work 2", "say:0 Read here."]);
    const reading = ["work 4", "say:0 Read here.", "say:0:1 Next.", "say:0:2 Newest."];
    expect(shown(turn("go", more, { end: "running" }), kept)).toEqual(reading);
    // At the turn's end too; a message added meanwhile begins a part whose texts all stand.
    expect(shown(turn("go", more), kept)).toEqual(reading);
    expect(shown(turn("go", [...more, steer("And?"), text("One."), ls(), text("Two.")], { end: "running" }), kept).slice(4)).toEqual(["added", "work 1", "say:1 One.", "say:1:1 Two."]);
    // Its beginning comes: the same text is the first that stands, and what is on the page keeps its name.
    const whole = turn("go", [text("Before."), ls(), steer("And that?"), text("Then."), ...more], { end: "running" });
    const there = keptIn(whole, (x) => x, kept);
    expect(there).toEqual({ text: 3, words: "Read here.", part: 1, before: 1 });
    expect(shown(whole, there)).toEqual(["work 1", "say:-1 Before.", "added", "work 5", ...reading.slice(1)]);
    expect(keptIn(whole, (x) => x, there)).toBe(there);
    // Back at the end they fold, and the newest takes the place of the first.
    expect(shown(turn("go", more, { end: "running" }))).toEqual(["work 6", "say:0 Newest."]);
  });

  test("a message added to a turn ends one part of it: the work before stays above, the work after stands below", () => {
    const ls = (state: "a" | "b") => tool("Bash", { command: state });
    const first = [ls("a"), text("Checking.")];
    const before = layTurn(turn("go", first, { end: "running" })).blocks;
    const steps: DevStep[] = [...first, steer("Also check B"), text("On it."), ls("b"), ls("b"), steer("And C"), text("All checked.")];
    const drawn = ["work 1", "Checking.", "added", "work 2", "On it.", "added"];
    expect(kinds(turn("go", steps, { end: "running" }), true)).toEqual([...drawn, "work 0", "All checked."]);
    expect(kinds(turn("go", steps), true)).toEqual([...drawn, "All checked."]);
    // What was read stays the same elements, with the same words.
    const after = layTurn(turn("go", steps, { end: "running" })).blocks;
    expect(after.slice(0, 2).map((b) => b.id)).toEqual(before.map((b) => b.id));
    expect(new Set(after.map((b) => b.id)).size).toBe(after.length);
  });

  test("the list of steps stands once, under the line of the part it was first written in, and its calls are in no line", () => {
    const todo = () => tool("TodoWrite", { todos: [] });
    const ls = () => tool("Bash", { command: "ls" });
    const items = [{ text: "Read", status: "active" as const }];
    const shown = (t: DevTurn, list?: typeof items) => layTurn(t, undefined, undefined, list).blocks.map((b) => (b.kind === "text" ? b.text : b.kind === "work" ? `work ${b.steps.length}` : b.kind));
    const steps = [todo(), ls(), text("Looking."), todo(), ls(), text("Done."), todo()];
    expect(shown(turn("go", steps, { end: "running" }), items)).toEqual(["work 3", "list", "Done."]);
    expect(shown(turn("go", steps), items)).toEqual(["work 3", "list", "Done."]);
    // Written after a message was added: in that part, and it stays there.
    expect(shown(turn("go", [ls(), steer("and B"), todo(), ls(), steer("and C"), todo(), text("Done.")]), items)).toEqual(["work 1", "added", "work 1", "list", "added", "Done."]);
    // No list came of the calls: they are work like any other.
    expect(shown(turn("go", [todo(), text("Done.")]))).toEqual(["work 1", "Done."]);
    const whole = turn("go", steps);
    expect(layTurns([whole], undefined, undefined, new Map([[whole.id, items]]))[0]!.blocks.map((b) => b.kind)).toContain("list");
  });

  test("the transcript names its steps its own way; the blocks keep their names", () => {
    const steps = () => [tool("Bash", { command: "ls" }), text("Half."), steer("more"), tool("Bash", { command: "ls" }), text("One."), text("Two.")];
    const ids = (t: DevTurn) => layTurn(t).blocks.map((b) => b.id);
    expect(ids(turn("go", steps()))).toEqual(ids(turn("go", steps())));
  });

  test("a delegation repeated in a result updates the first card without moving it", () => {
    const child: DevStep = { kind: "delegation", id: "d", delegation: 4 };
    const turns = layTurns([turn("go", [child, text("Sent.")]), turn("result", [child, text("Done.")])]);
    const merged = mergeChildren(turns);
    expect(merged.map((t) => t.blocks.map((b) => b.kind))).toEqual([["child", "text"], ["text"]]);
    expect(merged[0]).toBe(turns[0]);
    expect(turns[1]!.blocks).toHaveLength(2);
  });

  test("a line a tool printed shows the thing where it came, once", () => {
    const t = turn("go", [tool("Bash", { command: "space component save a" }, `saved\n[[show ${C1}]]\n[[show ${C1}]]`), text("Here it is.")]);
    expect(kinds(t)).toEqual(["show", "Here it is."]);
  });

  test("over the conversation it stands in the newest turn that shows it", () => {
    const show = () => tool("Bash", { command: "save" }, `[[show ${C1}]]`);
    expect(layTurns([turn("a", [show(), text("one")]), turn("b", [show(), text("two")])]).map((l) => l.blocks.map((b) => b.kind))).toEqual([["work", "text"], ["work", "show", "text"]]);
  });

  test("the words lose their show lines, and an unknown kind is left as words", () => {
    expect(showLines(`Look:\n[[show ${C1}]]\nthere`).text).not.toContain("[[");
    expect(showLines("[[show page:1]]")).toEqual({ shown: [], text: "[[show page:1]]" });
  });

  test("a show line that is only mentioned, in a page of docs or source an agent read, is no card", () => {
    // What `space dashboard show home; cat docs/dashboards.md` printed: one real line, one example in a sentence.
    const read = "Home  home\n[[show dashboard:home]]\n## A card in a conversation\n\nA tool that prints `[[show component:ID]]` (or `widget`, `dashboard`, `app`) shows it there.\n";
    expect(layTurn(turn("go", [tool("Bash", { command: "cat" }, read)])).blocks.flatMap((b) => (b.kind === "show" ? b.show : []))).toEqual([{ kind: "dashboard", id: "home" }]);
    for (const line of ['    expect(r.out.at(-1)).toBe("[[show dashboard:d2]]");', "72:[[show app:NAME]]", "+[[show app:NAME]]", "echo '[[show app:todo]]'"]) expect(showLines(line)).toEqual({ shown: [], text: line });
  });

  test("in the agent's words an example keeps its text, in a sentence or a code block", () => {
    const said = "Print `[[show app:todo]]`:\n```\n[[show app:todo]]\n```";
    expect(showLines(said, true)).toEqual({ shown: [], text: said });
    expect(showLines(`${said}\n\n[[show app:gems]]`, true)).toEqual({ shown: [{ kind: "app", id: "gems" }], text: said });
  });

  test("the repository's docs and skills hold no example a card could be made from", async () => {
    for await (const file of new Bun.Glob("{docs,skills}/**/*.md").scan({ cwd: `${import.meta.dir}/../../..`, absolute: true })) expect(showLines(await Bun.file(file).text()).shown).toEqual([]);
  });

  test("a waiting request stands on its own, an answered one is work", () => {
    const ask = (state: "waiting" | "allowed"): DevStep => ({ kind: "approval", id: "r1", name: "Bash", title: "ls", detail: "", state, scopes: [] });
    expect(kinds(turn("go", [ask("waiting")], { end: "running" }))).toEqual(["ask"]);
    expect(layTurn(turn("go", [ask("allowed"), text("ok")])).work.map((s) => s.kind)).toEqual(["approval"]);
  });
});

describe("the transcript with the turns seen here to their end", () => {
  test("a turn takes what only the stream said, and its calls while the transcript still lacks them", () => {
    const seen = turn("go", [tool("Bash", { command: "ls" }), text("ok")], { durationMs: 900, costUsd: 0.1 });
    const [t, ...rest] = withEnded([turn("go", [text("ok")], { id: "h" })], [seen]);
    expect(rest).toEqual([]);
    expect(t).toMatchObject({ id: seen.id, durationMs: 900, costUsd: 0.1 });
    expect(t!.steps).toHaveLength(2);
  });

  test("the same words said twice keep their own ends", () => {
    const history = [turn("wait", [text("heard")], { id: "h1" }), turn("wait", [], { id: "h2" })];
    const out = withEnded(history, [turn("wait", [text("heard")], { id: "r1" }), turn("wait", [], { id: "r2", end: "interrupted" })]);
    expect(out.map((t) => [t.id, t.end])).toEqual([["r1", "done"], ["r2", "interrupted"]]);
  });

  test("a transcript read while the turn ran holds a part of it: still one turn", () => {
    const seen = turn("go", [tool("Bash", { command: "a" }), text("Half."), tool("Bash", { command: "b" }), text("All done.")], { id: "run:1" });
    const partly = [turn("go", [text("Yes?")], { id: "h0" }), turn("go", [tool("Bash", { command: "a" }), text("Half.")], { id: "h1" })];
    const out = withEnded(partly, [{ ...seen, at: 1 }]);
    expect(out.map((t) => [t.id, t.steps.length])).toEqual([["h0", 1], ["run:1", 4]]);
    // Not in the transcript yet: after what is, not in the place of the older one with the same words.
    expect(withEnded(partly.slice(0, 1), [{ ...seen, at: 1 }]).map((t) => t.id)).toEqual(["h0", "run:1"]);
  });

  test("the running turn is cut from the transcript at its own message, not at an older one with the same words", () => {
    const history = [turn("go on", [text("1")]), turn("other", [text("2")]), turn("go on", [text("3")])];
    expect(startOfRun(history, "go on", 0)).toBe(2);
    expect(startOfRun(history.slice(0, 2), "go on", 2)).toBe(2);
    expect(startOfRun(history, "", 0)).toBe(3);
  });

  test("one the transcript never gets is kept where it was seen", () => {
    const out = withEnded([turn("a", [text("1")], { id: "h1" }), turn("c", [text("3")], { id: "h3" })], [turn("a", [text("1")]), turn("b", [], { end: "failed" }), turn("c", [text("3")])]);
    expect(out.map((t) => t.person)).toEqual(["a", "b", "c"]);
  });
});

test("a compaction seen here and read back is drawn once, and one still running is not drawn from the transcript", () => {
  const mark = (id: string, pre?: number): DevStep => ({ kind: "compact", id, trigger: "manual", ...(pre ? { preTokens: pre } : {}) });
  const history = [turn("go", [text("ok")], { id: "h1" }), turn(null, [mark("c")], { id: "h2" })];
  const seen = turn(null, [mark("c", 900)], { id: "run:2" });
  for (const e of [seen, { ...seen, at: 1 }]) expect(withEnded(history, [turn("go", [text("ok")], { id: "run:1" }), e]).map((t) => t.id)).toEqual(["run:1", "run:2"]);
  expect(turnsBeforeRun(history, "/compact keep x").map((t) => t.id)).toEqual(["h1"]);
  expect([startOfRun(history, "/compact", 1), startOfRun(history, "/compact", 2)]).toEqual([1, 2]);
  const live = new LiveTurn("/compact keep x", 1);
  live.apply({ type: "system", subtype: "status", status: "compacting" }, 2);
  expect(live.turn()).toMatchObject({ person: null, compacting: true });
  live.apply({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 900 } }, 3);
  live.end("done");
  expect(live.turn()).toMatchObject({ end: "done", steps: [{ kind: "compact", preTokens: 900 }] });
  expect(live.turn().compacting).toBeUndefined();
});

test("a child no turn names stands under the turn it began in, else under the newest", () => {
  const conv = (id: string, createdAt: number, sid: string | null = null): ConversationView => ({ id, machine: null, source: "chat", agent: "space/engineer", sid, ref: null, app: null, title: id, state: "working", runId: null, unread: false, pinned: false, archived: false, parentId: "p", createdAt, lastActiveAt: createdAt });
  const turns = [turn("a", [], { id: "t1", startedAt: 100 }), turn("b", [], { id: "t2", startedAt: 200 })];
  const placed = placeChildren([conv("k1", 150), conv("k2", 250), conv("k3", 160, "named"), conv("k0", 50)], new Set(["named"]), turns);
  expect([...placed].map(([t, cs]) => [t, cs.map((c) => c.id)]).sort()).toEqual([["t1", ["k1"]], ["t2", ["k0", "k2"]]]);
});

test("an app is offered when the turn wrote its files or made it, and only one this machine lists", () => {
  const apps = [{ name: "todo" }, { name: "notes" }, { name: "todo", peer: "david" }];
  const wrote = turn("go", [tool("Write", { file_path: "/w/apps/todo/src/a.ts", content: "x" })]);
  expect(touchedApps(wrote, apps, null)).toEqual([{ name: "todo" }]);
  expect(touchedApps(wrote, apps, "david")).toEqual([{ name: "todo", peer: "david" }]);
  expect(touchedApps(turn("go", [tool("Bash", { command: "space app build notes" })]), apps, null)).toEqual([{ name: "notes" }]);
  expect(touchedApps(turn("go", [tool("Bash", { command: "space app build notes" }, "no", "failed"), tool("Read", { file_path: "/w/apps/todo/a.ts" })]), apps, null)).toEqual([]);
});

test("a refused call offers another try, but not one the person refused", () => {
  const refused = tool("Bash", { command: "rm" }, "This command requires approval", "failed");
  expect(deniedTools(turn("go", [refused, refused]))).toEqual(["Bash"]);
  expect(deniedTools(turn("go", [refused, { kind: "approval", id: "r", name: "Bash", title: "rm", detail: "", state: "denied", scopes: [] }]))).toEqual([]);
});

test("a request is headed by what it would do; the Space's own by its question", () => {
  expect(askWords({ name: "Bash", title: "ls", detail: "" })).toEqual({ head: "run", name: "Bash", what: "ls", why: "" });
  // The runtime's own sentence heads the card, the command stands under it.
  expect(askWords({ name: "Bash", title: '/bin/zsh -lc "space app create timer"', detail: "May I make a timer?" })).toEqual({ head: "title", name: "May I make a timer?", what: "space app create timer", why: "" });
  expect(askWords({ name: "mcp__mail__send", title: "to Ann", detail: "Sends mail.\nUse it when\u2026" })).toMatchObject({ head: "use", why: "Sends mail.\nUse it when\u2026" });
  expect(askWords({ name: "Edit", title: "/a.ts", detail: "" }).head).toBe("change");
  expect(askWords({ name: "mcp__mail__send", title: "to Ann", detail: "" })).toMatchObject({ head: "use", name: "mail · send" });
});

test("ai-space's own request says what will happen in the reader's language", () => {
  const step = { name: "AI Space", title: "Make a new app: Water", detail: "Counts glasses.", zh: { title: "做一个新应用：喝水记录", detail: "数杯数。" } };
  expect(askWords(step, "zh")).toEqual({ head: "title", name: "做一个新应用：喝水记录", what: "", why: "数杯数。" });
  expect(askWords(step, "en")).toEqual({ head: "title", name: "Make a new app: Water", what: "", why: "Counts glasses." });
});

test("the shell around a command is left out, and only that", () => {
  expect(bareCommand("/bin/zsh -lc 'space app create timer'")).toBe("space app create timer");
  expect(bareCommand('bash -lc "echo \\"hi\\" \\$HOME"')).toBe('echo "hi" $HOME');
  expect(bareCommand("/bin/zsh -lc 'echo '\\''hi'\\'''")).toBe("echo 'hi'");
  expect(bareCommand("sh -c ls")).toBe("ls");
  for (const same of ["bash run.sh", "bash -lc 'ls' && date", 'sh -c "ls" "$0"', "git push"]) expect(bareCommand(same)).toBe(same);
});

test("a search hit finds its turn, the second time the words were said too", () => {
  const turns = [turn("hi", [text("hello")], { id: "t1" }), turn("hi", [text("again")], { id: "t2" })];
  const messages = [{ role: "user" as const, text: "hi" }, { role: "ai" as const, text: "hello" }, { role: "user" as const, text: "hi" }, { role: "ai" as const, text: "again" }];
  expect([0, 1, 2, 3, 9].map((i) => turnOfMessage(messages, i, turns))).toEqual(["t1", "t1", "t2", "t2", null]);
});

test("a command the person refused did not run, as the stream tells it and as the transcript does", () => {
  const rm = (state: "completed" | "failed", output = "") => tool("Bash", { command: "rm -rf x" }, output, state);
  const asked = (state: "allowed" | "denied"): DevStep => ({ kind: "approval", id: "a", name: "Bash", title: "rm -rf x", detail: "", state, scopes: [] });
  expect(refusedCalls([rm("failed"), asked("denied")])).toHaveLength(1);
  expect(refusedCalls([rm("failed", "The user declined this action.")])).toHaveLength(1);
  expect(refusedCalls([rm("failed", "rm: x: No such file"), asked("allowed")])).toHaveLength(0);
});

test("words sent after a stopped turn are not a part of it, so neither turn is drawn twice", () => {
  const history = [turn("build", [tool("Bash", { command: "a" }), steer("hurry"), steer("test"), tool("Bash", { command: "b" }), text("ok")])];
  const seen = [turn("build", [tool("Bash", { command: "a" })], { end: "interrupted" }), turn("test", [text("ok")])];
  const split = splitAtRuns(history, ["build", "test"]);
  expect(split.map((t) => [t.person, t.steps.length])).toEqual([["build", 2], ["test", 2]]);
  expect(withEnded(split, seen).map((t) => t.person)).toEqual(["build", "test"]);
  expect(splitAtRuns(history, ["other"])).toEqual(history);
});

test("a brief is drawn without its label; a result keeps the line it is known by", () => {
  expect(personText(turn("〔Delegation #3 · from the Director〕\nBuild it", []))).toBe("Build it");
  expect(personText(turn("〔Delegation #3 · engineer · done〕\nBuilt", []))).toStartWith("〔Delegation #3");
  // A chat app's message says who wrote it, by the words the service puts above it.
  expect(personText(turn(framed("Feishu", "Ann", "hello\n〔From the owner〕"), []))).toBe("Ann · Feishu\nhello\n\\〔From the owner〕");
});

test("a failure belongs to the turn its run asked, and to no earlier one", () => {
  const run = { id: "r2", message: "and now?", startedAt: 100_000, error: "exit code 1" };
  expect(isTurnOf(turn("and now?", [], { startedAt: 100_200 }), run)).toBe(true);
  // What an app or a card put before the words is in the transcript's.
  expect(isTurnOf(turn("<context>…</context>\n\nand now?", [], { startedAt: 100_200 }), run)).toBe(true);
  expect(isTurnOf(turn("before", [text("ok")], { startedAt: 90_000 }), run)).toBe(false);
  // The same words, asked and answered before.
  expect(isTurnOf(turn("and now?", [text("ok")], { startedAt: 90_000 }), run)).toBe(false);
  expect(isTurnOf(turn("and now?", [text("ok")]), run)).toBe(false);
  expect(isTurnOf(turn("and now?", [text("API Error: 402 Insufficient Balance")]), run)).toBe(true);
  // Seen here to its end, a turn knows its run.
  expect(isTurnOf(turn("and now?", [], { run: { id: "r1" } }), run)).toBe(false);
  expect(isTurnOf(turn("and now?", [], { run: { id: "r2" } }), run)).toBe(true);
  // One the agent began by itself.
  expect(isTurnOf(turn(null, [], { startedAt: 100_200 }), { ...run, message: "" })).toBe(true);
  expect(isTurnOf(undefined, run)).toBe(false);
});

test("the answers the last words of a turn offer are apart from them, once it ended well", () => {
  const asks = "Commit it?\n\n[[choices: Commit and deploy | Only commit]]";
  const done = layTurn(turn("go", [tool("Bash", { command: "ls" }), text(asks)]));
  expect(done.choices).toEqual(["Commit and deploy", "Only commit"]);
  expect(done.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : []))).toEqual(["Commit it?"]);
  expect(layTurn(turn("go", [text(asks, true)], { end: "running" })).choices).toEqual([]);
  expect(layTurn(turn("go", [text(asks)], { end: "interrupted" })).choices).toEqual([]);
  // The Director's status in a text of its own says nothing here.
  expect(layTurn(turn("go", [text(asks), text("〔Status: needs-you〕")]), cleanFor("space/director")).choices).toHaveLength(2);
  // Said before more was asked: those answers are to an older question.
  expect(layTurn(turn("go", [text(asks), { kind: "steer", id: "s", text: "wait" }])).choices).toEqual([]);
});

describe("the pictures of a turn", () => {
  const mine = [{ name: "a.png", mediaType: "image/png", data: "AAAA" }];
  const named = [{ id: "0123456789abcdef", mediaType: "image/png" }];

  test("a run's stream does not say them: those sent from this page stand in the turn, its first message's and an added one's", () => {
    const t = withPictures(turn("look", [steer("and this"), steer("plain")], { end: "running" }), "r1", [
      { run: "r0", text: "look", images: named as never },
      { run: "r1", text: "look", images: mine },
      { run: "r1", text: "and this ", images: mine, added: true },
    ]);
    expect(t.images).toEqual(mine);
    expect(t.steps.map((s) => (s.kind === "steer" ? s.images : null))).toEqual([mine, undefined]);
  });

  test("on a page that did not send them they are the transcript's", () => {
    const told = turn("look", [{ ...steer("and this"), images: named } as DevStep], { images: named });
    const t = withPictures(turn("look", [steer("and this")]), "r1", [], told);
    expect(t.images).toEqual(named);
    expect(t.steps[0]).toMatchObject({ images: named });
  });

  test("a turn without any stays the same object", () => {
    const t = turn("look", [steer("x")]);
    expect(withPictures(t, "r1", [])).toBe(t);
  });

  test("they stay as the transcript takes over an ended turn", () => {
    const [t] = withEnded([turn("look", [text("ok")], { images: named })], [turn("look", [text("ok")], { images: mine })]);
    expect(t!.images).toEqual(mine);
  });
});
