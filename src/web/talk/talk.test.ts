import { expect, test } from "bun:test";
import { openTalk, readTalk, talkOpened } from "../../space/talks/types.ts";
import { buildTalkScript } from "./build.ts";
import type { SpaceTalkApi } from "./talk.ts";

/** `/_space/talk.js` as it is served, in a page made of the few things it touches (docs/talks.md#on-the-page). */

const TALK = { id: "c1", ref: "todo/7", title: "Book", state: "needs-you", summary: "", url: "https://space.example/#/talk/c1", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
const script = buildTalkScript();

async function page(opts: { shell?: boolean; framed?: boolean; answer?: Response; panel?: string } = {}) {
  const js = (await script()).replaceAll("%SPACE_PANEL%", opts.panel ?? "https://space.example");
  const listeners = new Set<(e: unknown) => void>();
  const tabs: string[] = [];
  const said: unknown[] = [];
  const asked: { path: string; init: RequestInit }[] = [];
  const window: Record<string, unknown> = { open: (url: string) => void tabs.push(url) };
  const parent = { postMessage: (m: unknown) => (said.push(m), opts.shell && queueMicrotask(() => listeners.forEach((l) => l({ source: parent, data: talkOpened(readTalk(m, "open")!) })))) };
  window.parent = opts.framed ? parent : window;
  new Function("window", "fetch", "addEventListener", "removeEventListener", "console", js)(
    window,
    async (path: string, init: RequestInit) => (asked.push({ path, init }), opts.answer ?? Response.json({ ok: true, talk: TALK })),
    (_: string, l: (e: unknown) => void) => listeners.add(l),
    (_: string, l: (e: unknown) => void) => listeners.delete(l),
    { warn: () => {} },
  );
  return { api: window.spaceTalk as SpaceTalkApi, tabs, said, asked, listeners };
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
  expect([inShell.tabs, inShell.listeners.size]).toEqual([[], 0]);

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

test("a message that is not one of these is none", () => {
  for (const m of [null, "open", { type: "open", id: "x" }, { tag: "space-talk", type: "open", id: 1 }, { ...openTalk("x"), id: "x".repeat(200) }, talkOpened("x")]) expect(readTalk(m, "open")).toBeNull();
});
