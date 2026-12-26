import { expect, test } from "bun:test";
import { TALK_ANSWERED, TALK_COMPOSED, TALK_HELLO, TALK_WELCOME, composeTalk, openTalk, readCompose, readShowing, readTalk, saysHello, showing, talkOpened } from "../../space/talks/types.ts";
import { buildTalkScript } from "./build.ts";
import type { SpaceTalkApi } from "./talk.ts";

/** `/_space/talk.js` as it is served, in a page made of the few things it touches (docs/talks.md#on-the-page). */

const TALK = { id: "c1", ref: "todo/7", title: "Book", state: "needs-you", summary: "", url: "https://space.example/#/talk/c1", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
const script = buildTalkScript();

async function page(opts: { shell?: boolean; framed?: boolean; answer?: Response; panel?: string; app?: string; embedder?: string; from?: string } = {}) {
  const js = (await script()).replaceAll("%SPACE_PANEL%", opts.panel ?? "https://space.example").replaceAll("%SPACE_APP%", opts.app ?? "todo").replaceAll("%SPACE_EMBEDDER%", opts.embedder ?? "");
  const listeners = new Set<(e: unknown) => void>();
  const tabs: string[] = [];
  const said: unknown[] = [];
  const asked: { path: string; init: RequestInit }[] = [];
  const window: Record<string, unknown> = { open: (url: string) => void tabs.push(url) };
  const to: unknown[] = [];
  const hear = (data: unknown) => [...listeners].forEach((l) => l({ source: parent, origin: opts.from ?? "https://space.example", data }));
  const parent = {
    postMessage: (m: unknown, target: unknown) => {
      if (!saysHello(m)) said.push(m), to.push(target);
      const id = readTalk(m, "open");
      if (opts.shell) queueMicrotask(() => hear(saysHello(m) ? TALK_WELCOME : id ? talkOpened(id) : TALK_COMPOSED));
    },
  };
  window.parent = opts.framed ? parent : window;
  new Function("window", "fetch", "addEventListener", "removeEventListener", "console", "location", js)(
    window,
    async (path: string, init: RequestInit) => (asked.push({ path, init }), opts.answer ?? Response.json({ ok: true, talk: TALK })),
    (_: string, l: (e: unknown) => void) => listeners.add(l),
    (_: string, l: (e: unknown) => void) => listeners.delete(l),
    { warn: () => {} },
    { origin: "https://todo.space.example" },
  );
  await Bun.sleep(0);
  return { api: window.spaceTalk as SpaceTalkApi, tabs, said, to, asked, hear, waiting: () => listeners.size - (opts.framed ? 1 : 0) };
}

test("start asks this origin and answers the talk, or throws what the Space said", async () => {
  const p = await page();
  const input = { ref: "todo/7", title: "Book", text: "Find a hall" };
  expect(await p.api.start(input)).toEqual(TALK as never);
  expect(p.asked).toEqual([{ path: "/_space/talks", init: expect.objectContaining({ method: "POST", body: JSON.stringify(input) }) }]);
  const no = await page({ answer: Response.json({ ok: false, error: "the person does not let todo start conversations" }, { status: 403 }) });
  expect(no.api.start(input)).rejects.toThrow("does not let todo");
  expect((await page({ answer: new Response("<html>", { status: 502 }) })).api.start(input)).rejects.toThrow("HTTP 502");
});

test("open: beside the app in the shell, in a tab anywhere else", async () => {
  const inShell = await page({ framed: true, shell: true });
  inShell.api.open("c1");
  await Bun.sleep(600);
  expect(inShell.said).toEqual([openTalk("c1")]);
  expect([inShell.tabs, inShell.waiting()]).toEqual([[], 0]);

  const alone = await page();
  alone.api.open("c1");
  expect(alone.tabs).toEqual(["https://space.example/#/talk/c1"]);

  const elsewhere = await page({ framed: true });
  elsewhere.api.open("c1");
  expect(elsewhere.tabs).toEqual([]);
  await Bun.sleep(600);
  expect(elsewhere.tabs).toEqual(["https://space.example/#/talk/c1"]);

  // A connection's app has no address of its Space here.
  const remote = await page({ panel: "" });
  remote.api.open("c1");
  expect(remote.tabs).toEqual([]);
});

const NOTE = { summary: "Note 1", items: [{ kind: "note", id: 1, title: "One", open: true }] };

test("what the page shows goes to the shell it trusts and to nobody else", async () => {
  const p = await page({ framed: true, shell: true });
  p.api.context(NOTE);
  p.api.context(null);
  expect(p.said).toEqual([showing(NOTE), showing(null)]);
  expect(p.to).toEqual(["https://space.example", "https://space.example"]);
  // Said before the shell answered: it hears it then.
  const early = await page({ framed: true });
  early.api.context(NOTE);
  expect(early.said).toEqual([]);
  early.hear(TALK_WELCOME);
  expect(early.said).toEqual([showing(NOTE)]);
  for (const other of [{ from: "https://evil.test" }, { embedder: "https://other.example" }]) {
    const no = await page({ framed: true, shell: true, ...other });
    no.api.context(NOTE);
    expect(no.said).toEqual([]);
  }
});

test("compose: a draft beside the app in the shell, the panel's link anywhere else; none for another Space's app", async () => {
  const p = await page({ framed: true, shell: true });
  p.api.compose!({ text: "What does it mean?", selection: "one\ntwo" });
  await Bun.sleep(600);
  expect(p.said).toEqual([composeTalk("> one\n> two\n\nWhat does it mean?")]);
  expect(p.tabs).toEqual([]);
  const alone = await page();
  alone.api.compose!({ text: "Why?" });
  expect(alone.tabs).toEqual(["https://space.example/#chat=todo&text=Why%3F"]);
  expect((await page({ app: "" })).api.compose).toBeUndefined();
});

test("onAnswer calls back at each answer until it is stopped", async () => {
  const p = await page({ framed: true, shell: true });
  let n = 0;
  const stop = p.api.onAnswer(() => n++);
  p.hear(TALK_ANSWERED);
  stop();
  p.hear(TALK_ANSWERED);
  expect(n).toBe(1);
});

test("a message that is not one of these is none", () => {
  expect([readShowing(TALK_HELLO), readShowing(showing(null)), readCompose(openTalk("x")), readCompose(composeTalk("x".repeat(30_000)))?.length]).toEqual([undefined, { context: null }, null, 20_000]);
  for (const m of [null, "open", { type: "open", id: "x" }, { tag: "space-talk", type: "open", id: 1 }, { ...openTalk("x"), id: "x".repeat(200) }, talkOpened("x")]) expect(readTalk(m, "open")).toBeNull();
});
