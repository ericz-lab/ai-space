import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Inbox } from "./inbox.ts";
import { NotifyStore } from "./store.ts";
import type { Level } from "./types.ts";
import { removeTemp } from "../testing.ts";

let dir: string;
let store: NotifyStore;
let inbox: Inbox;
let seq = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "space-inbox-"));
  store = new NotifyStore(join(dir, "space.db"));
  inbox = new Inbox(store.db);
  seq = 0;
});

afterEach(async () => {
  store.close();
  await removeTemp(dir);
});

const add = (app: string, at: number, opts: { level?: Level; key?: string; title?: string; text?: string; url?: string } = {}) => {
  const id = `n_${String(++seq).padStart(4, "0")}`;
  store.addNotification({ id, app, level: opts.level ?? "info", title: opts.title, text: opts.text ?? `text ${seq}`, url: opts.url, key: opts.key, createdAt: at }, [
    { name: "default", status: "skipped" },
  ]);
  return id;
};

describe("Inbox", () => {
  test("notifications with the same app and key are one thread; the latest is shown with a count", () => {
    add("thesis", 1000, { level: "alert", key: "task:1:error", title: "task distill failed" });
    add("thesis", 2000, { level: "alert", key: "task:1:error", title: "task distill still failing (2 in a row)" });
    add("pulse", 1500, { level: "alert", key: "task:1:error", title: "pulse failed" });
    const plain = add("news", 3000, { text: "digest ready", url: "https://news.example/d/1" });
    add("news", 3500, { text: "another digest" });

    const items = inbox.list();
    expect(items.map((i) => [i.thread, i.count])).toEqual([
      ["n_0005", 1],
      [plain, 1],
      ["k:thesis:task:1:error", 2],
      ["k:pulse:task:1:error", 1],
    ]);
    const thesis = items.find((i) => i.app === "thesis")!;
    expect(thesis).toMatchObject({ title: "task distill still failing (2 in a row)", firstAt: 1000, lastAt: 2000, action: true, unread: true, done: false, notificationId: "n_0002" });
    expect(items.find((i) => i.thread === plain)).toMatchObject({ url: "https://news.example/d/1", action: false });
    expect(inbox.summary()).toEqual({ unread: 4, open: 2 });
  });

  test("of two at the same moment the later stored one is shown; a keyed notification's own id is no thread", () => {
    add("a", 1000, { key: "k:1", text: "first", level: "alert" });
    const second = add("a", 1000, { key: "k:1", text: "second" });
    const plain = add("a", 1000, { text: "alone" });
    expect(inbox.item("k:a:k:1")).toMatchObject({ notificationId: second, text: "second", level: "info", count: 2, key: "k:1" });
    expect(inbox.item(plain)).toMatchObject({ thread: plain, count: 1 });
    expect(inbox.item(second)).toBeUndefined();
    expect(inbox.mark(["k:a:k:1", plain, second, "k:a", "k:a:other"], { read: true }, 2000)).toBe(2);
    expect(inbox.summary()).toEqual({ unread: 0, open: 0 });
  });

  test("marking a thread looks it up in an index, however long the history is", () => {
    add("a", 1000, { key: "x" });
    const plans: string[] = [];
    const db = store.db;
    const query = db.query.bind(db);
    const seen = spyOn(db, "query").mockImplementation(((sql: string) => {
      if (/FROM notifications/.test(sql)) plans.push(...query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail));
      return query(sql);
    }) as typeof db.query);
    try {
      inbox.mark(["k:a:x"], { read: true }, 2000);
    } finally {
      seen.mockRestore();
    }
    expect(plans).toHaveLength(2);
    for (const p of plans) expect(p).toStartWith("SEARCH");
  });

  test("alerts counts recent unread alert and warn threads that are not done", () => {
    add("thesis", 1000, { level: "alert", key: "old" });
    add("pulse", 5000, { level: "warn", key: "w" });
    add("pulse", 5100, { level: "alert", key: "read" });
    add("pulse", 5200, { level: "alert", key: "done" });
    add("news", 6000, { text: "digest" });
    inbox.mark(["k:pulse:read"], { read: true }, 5500);
    inbox.mark(["k:pulse:done"], { done: true }, 5500);
    expect(inbox.alerts(4000)).toBe(1);
    expect(inbox.alerts(0)).toBe(2);
    // A newer alert in a read thread makes it count again.
    add("pulse", 7000, { level: "alert", key: "read" });
    expect(inbox.alerts(4000)).toBe(2);
    expect(inbox.summary().unread).toBe(4);
  });

  test("read and done hold until a newer notification arrives in the thread", () => {
    add("thesis", 1000, { level: "alert", key: "k1" });
    const info = add("news", 1100);
    expect(inbox.mark(["k:thesis:k1"], { done: true }, 2000)).toBe(1);
    expect(inbox.mark([info, "n_unknown"], { read: true }, 2000)).toBe(1);
    expect(inbox.summary()).toEqual({ unread: 0, open: 0 });
    expect(inbox.list({ filter: "done" }).map((i) => i.thread)).toEqual(["k:thesis:k1"]);

    add("thesis", 3000, { level: "alert", key: "k1" });
    const reopened = inbox.list({ app: "thesis" })[0]!;
    expect(reopened).toMatchObject({ count: 2, unread: true, done: false });
    expect(inbox.summary()).toEqual({ unread: 1, open: 1 });

    inbox.mark(["k:thesis:k1"], { read: true }, 4000);
    expect(inbox.list({ filter: "unread" })).toEqual([]);
    expect(inbox.list({ filter: "open", action: true }).map((i) => i.thread)).toEqual(["k:thesis:k1"]);
    inbox.mark(["k:thesis:k1"], { read: false }, 5000);
    expect(inbox.summary().unread).toBe(1);
  });

  test("filters by app and action; read-all marks every unread thread, optionally per app", () => {
    add("a", 1000, { level: "warn" });
    add("a", 1100, { level: "success" });
    add("b", 1200, { level: "report" });
    expect(inbox.list({ action: true }).map((i) => i.app)).toEqual(["a"]);
    expect(inbox.list({ app: "b" }).length).toBe(1);
    expect(inbox.readAll(2000, "a")).toBe(2);
    expect(inbox.summary()).toEqual({ unread: 1, open: 1 });
    expect(inbox.readAll(2000)).toBe(1);
    expect(inbox.summary().unread).toBe(0);
  });

  test("a page is the list and the summary of one query, also when the list is empty", () => {
    expect(inbox.page()).toEqual({ items: [], summary: { unread: 0, open: 0 } });
    add("a", 1000, { level: "warn" });
    add("a", 1100, { level: "success" });
    add("b", 1200, { level: "report", key: "k" });
    add("b", 1300, { level: "report", key: "k" });
    inbox.mark(["k:b:k"], { read: true }, 2000);
    for (const opts of [{}, { app: "a" }, { action: true }, { filter: "unread" as const }, { filter: "done" as const }, { limit: 1 }]) {
      expect(inbox.page(opts)).toEqual({ items: inbox.list(opts), summary: inbox.summary() });
    }
    expect(inbox.page({ filter: "done" }).items).toEqual([]);
    expect(inbox.page({ filter: "done" }).summary).toEqual({ unread: 2, open: 1 });
  });

  test("focus is unread threads and action threads not done", () => {
    const readInfo = add("a", 1000);
    const unreadInfo = add("a", 1100);
    add("a", 1200, { level: "alert", key: "read-open" });
    add("a", 1300, { level: "warn", key: "done" });
    inbox.mark([readInfo, "k:a:read-open"], { read: true }, 2000);
    inbox.mark(["k:a:done"], { done: true }, 2000);
    expect(inbox.list({ filter: "focus" }).map((i) => i.thread)).toEqual(["k:a:read-open", unreadInfo]);
    expect(inbox.page({ filter: "focus" })).toEqual({ items: inbox.list({ filter: "focus" }), summary: inbox.summary() });
  });

  test("a quiet app keeps only its alert and warn threads in the inbox; its own list shows all of it", () => {
    add("feed", 1000, { text: "signal 1" });
    add("feed", 1100, { level: "success", key: "s" });
    add("feed", 1200, { level: "alert", key: "stall" });
    add("feed", 1250, { level: "info", key: "turns" });
    add("other", 1300, { text: "news" });
    expect(inbox.summary()).toEqual({ unread: 5, open: 1 });
    expect(inbox.quiet()).toEqual([]);

    expect(inbox.setQuiet("feed", true, 2000)).toEqual(["feed"]);
    expect(inbox.setQuiet("feed", true, 2100)).toEqual(["feed"]);
    expect(inbox.list().map((i) => i.thread)).toEqual(["n_0005", "k:feed:stall"]);
    expect(inbox.list({ filter: "focus" }).map((i) => i.thread)).toEqual(["n_0005", "k:feed:stall"]);
    expect(inbox.list({ app: "feed" }).length).toBe(4);
    expect(inbox.summary()).toEqual({ unread: 2, open: 1 });
    expect(inbox.alerts(0)).toBe(1);
    for (const opts of [{}, { app: "feed" }, { filter: "unread" as const }, { filter: "focus" as const }]) {
      expect(inbox.page(opts)).toEqual({ items: inbox.list(opts), summary: inbox.summary() });
    }

    // The latest notification decides: a thread that turns alert comes back.
    add("feed", 1400, { level: "alert", key: "turns" });
    expect(inbox.list().map((i) => i.thread)).toContain("k:feed:turns");
    expect(inbox.summary()).toEqual({ unread: 3, open: 2 });

    // Read-all leaves what is hidden as it was; asked for the app, it reads all of it.
    expect(inbox.readAll(3000)).toBe(3);
    expect(inbox.list({ app: "feed", filter: "unread" }).length).toBe(2);
    expect(inbox.readAll(3000, "feed")).toBe(2);

    expect(inbox.setQuiet("feed", false, 4000)).toEqual([]);
    expect(inbox.list().length).toBe(5);
  });

  test("an app set off keeps none of its threads in the inbox, alerts included; its own list shows all of it", () => {
    add("trade-agent", 1000, { text: "signal 1" });
    add("trade-agent", 1100, { level: "alert", key: "stall" });
    add("other", 1200, { text: "news" });
    add("other", 1300, { level: "warn", key: "w" });
    expect(inbox.summary()).toEqual({ unread: 4, open: 2 });
    expect(inbox.mode("trade-agent")).toBe("all");

    inbox.setMode("trade-agent", "off", 2000);
    expect(inbox.mode("trade-agent")).toBe("off");
    expect(inbox.muted()).toEqual(["trade-agent"]);
    expect(inbox.quiet()).toEqual([]);
    expect(inbox.list().map((i) => i.app)).toEqual(["other", "other"]);
    expect(inbox.summary()).toEqual({ unread: 2, open: 1 });
    expect(inbox.alerts(0)).toBe(1);
    expect(inbox.list({ app: "trade-agent" }).length).toBe(2);
    expect(inbox.page({ filter: "focus" })).toEqual({ items: inbox.list({ filter: "focus" }), summary: inbox.summary() });
    // Read-all without an app leaves the hidden threads unread.
    expect(inbox.readAll(3000)).toBe(2);
    expect(inbox.list({ app: "trade-agent", filter: "unread" }).length).toBe(2);

    // Off to alerts only and back to everything.
    inbox.setMode("trade-agent", "alerts", 4000);
    expect(inbox.quiet()).toEqual(["trade-agent"]);
    expect(inbox.muted()).toEqual([]);
    expect(inbox.list().map((i) => i.thread)).toContain("k:trade-agent:stall");
    expect(inbox.setQuiet("trade-agent", false, 5000)).toEqual([]);
    expect(inbox.mode("trade-agent")).toBe("all");
    expect(inbox.list().length).toBe(4);
  });

  test("apps lists every app with notifications or a mode, most notifications first", () => {
    add("a", 1000);
    add("b", 1100);
    add("b", 1200);
    inbox.setMode("c", "off", 1300);
    inbox.setMode("a", "alerts", 1400);
    expect(inbox.apps()).toEqual([
      { app: "b", mode: "all", count: 2, lastAt: 1200 },
      { app: "a", mode: "alerts", count: 1, lastAt: 1000 },
      { app: "c", mode: "off", count: 0, lastAt: null },
    ]);
  });

  test("a quiet table from before modes gets the column, its rows alerts only", () => {
    store.db.exec("DROP TABLE inbox_quiet; CREATE TABLE inbox_quiet (app TEXT PRIMARY KEY, set_at INTEGER NOT NULL); INSERT INTO inbox_quiet VALUES ('feed', 1)");
    const again = new Inbox(store.db);
    expect(again.quiet()).toEqual(["feed"]);
    expect(again.mode("feed")).toBe("alerts");
  });

  test("state of threads whose notifications were pruned is dropped on open", () => {
    const id = add("a", 1000);
    inbox.mark([id], { read: true }, 2000);
    store.db.exec("DELETE FROM notifications");
    new Inbox(store.db);
    expect(store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM inbox_state").get()!.n).toBe(0);
  });
});
