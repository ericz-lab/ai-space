import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import type { ConversationView } from "../conversations/types.ts";
import type { NotifySetting } from "../develop/store.ts";
import { WorkNotices } from "./notices.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanups.splice(0)) f();
});

const WAIT = 20;
const row = (id: string, over: Partial<ConversationView> = {}): ConversationView => ({ id: `mac/${id}`, machine: "mac", source: "chat", agent: "space/assistant", sid: id, ref: null, app: null, title: `Title ${id}`, state: "working", runId: "r1", unread: true, pinned: false, archived: false, parentId: null, createdAt: 1, lastActiveAt: Date.now(), ...over });
const waits = (id: string, request = "1", over: Partial<ConversationView> = {}) => row(id, { state: "needs-you", ask: { id: `r1/${request}`, kind: "permission", text: "Bash: ls", count: 1 }, ...over });

function setup(db = new Database(":memory:")) {
  const now = { rows: [] as ConversationView[], online: true, setting: "all" as NotifySetting, looking: new Set<string>() };
  const sent: { title: string; text: string; url: string; key: string }[] = [], settled: string[] = [];
  const listeners = new Set<() => void>();
  const notices = new WorkNotices({
    db,
    conversations: { list: () => ({ conversations: now.rows, machines: [{ name: "mac", online: now.online, heardAt: 1 }] }) as never },
    peers: { onChange: (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn)), spaceOf: () => "mac-space" } as never,
    open: { has: (id: string) => now.looking.has(id), onLeave: () => () => {} } as never,
    setting: () => now.setting, notify: async (n) => void sent.push(n as never), settled: (k) => void settled.push(k), panelBase: "https://phone", unansweredMs: WAIT,
  });
  cleanups.push(() => notices.close());
  const see = async (...rows: ConversationView[]) => {
    now.rows = rows;
    for (const f of listeners) f();
    await Bun.sleep(WAIT * 4);
  };
  return { db, now, sent, settled, notices, see };
}

test("off until turned on; what was there then is not told", async () => {
  const s = setup();
  await s.see(waits("a"));
  expect(s.sent).toEqual([]);
  s.notices.turn(true);
  await s.see(waits("a"), row("b", { state: "done" }));
  expect(s.sent).toEqual([]);
  expect(s.notices.on()).toBe(true);
});

test("a new wait is told once, over looks and a restart, and settled when answered; a second request is told again", async () => {
  const s = setup();
  s.notices.turn(true);
  await s.see(row("a"));
  await s.see(waits("a"));
  await s.see(waits("a"));
  expect(s.sent).toMatchObject([{ title: "Waiting for you: Title a", url: "https://phone/#/work/mac%2Fa", key: "work:mac-space/a:needs" }]);
  s.notices.close();
  const again = setup(s.db);
  await again.see(waits("a"));
  expect(again.sent).toEqual([]);
  await again.see(row("a"));
  expect(again.settled).toEqual(["work:mac-space/a:needs"]);
  await again.see(waits("a", "2"));
  expect(again.sent).toHaveLength(1);
});

test("answered at the computer at once, looked at here or there, a delegate of a conversation here: not told", async () => {
  const s = setup();
  s.notices.turn(true);
  await s.see(row("a"));
  void s.see(waits("a"));
  await Bun.sleep(WAIT / 2);
  await s.see(row("a"));
  s.now.looking.add("mac/b");
  await s.see(waits("b"), waits("c", "1", { open: true }), waits("d", "1", { railParentId: "here" }));
  expect(s.sent).toEqual([]);
  // Left without an answer, it is told.
  s.now.looking.clear();
  await s.see(waits("b"));
  expect(s.sent).toHaveLength(1);
});

test("an end is told once where the setting asks for it, and not when it was read or stopped", async () => {
  const s = setup();
  s.notices.turn(true);
  await s.see(row("a"), row("b"), row("c"));
  const ended = [row("a", { state: "done" }), row("b", { state: "idle", unread: false }), row("c", { state: "failed" })];
  await s.see(...ended);
  await s.see(...ended);
  expect(s.sent.map((n) => [n.title, n.url])).toEqual([["Done: Title a", "https://phone/#/talk/mac%2Fa"], ["Failed: Title c", "https://phone/#/talk/mac%2Fc"]]);
  s.now.setting = "needs-you";
  await s.see(...ended, row("d", { state: "done", runId: "r9" }));
  expect(s.sent).toHaveLength(2);
});

test("a machine that is away says nothing, and nothing is said twice when it is back", async () => {
  const s = setup();
  s.notices.turn(true);
  await s.see(row("a"));
  await s.see(waits("a"));
  s.now.online = false;
  await s.see(waits("a"), waits("b"));
  s.now.online = true;
  await s.see(waits("a"));
  expect(s.sent).toHaveLength(1);
});
