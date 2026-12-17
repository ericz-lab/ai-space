/**
 * The desktop-shell services against the fake Space (dev/fake-space.ts), without Electron: the
 * tray's menu from what the monitor read, the inbox's mark, and the chat stream Quick Chat's page
 * (the panel's Chat.tsx) follows: a scripted reply, an approval, a stop, a steer, a reattach.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import { t } from "../shared/i18n.ts";
import { SeenRecord } from "../shared/notifications.ts";
import { SpaceMonitor } from "./monitor.ts";
import { SpaceClient } from "./space-client.ts";
import type { LocalSpaceView } from "../shared/local-space.ts";
import { trayModel, trayTemplate } from "./tray-menu.ts";

let fake: FakeSpace;
beforeAll(() => {
  // The chat written at a tenth of its pace: the slow reply still runs some 9 s, far past the steer
  // and the stop sent right after its first word.
  fake = startFakeSpace({ pace: 0.1 });
});
afterAll(() => fake.stop());

const en = (key: Parameters<typeof t>[1], vars?: Record<string, string | number>) => t("en", key, { brand: "AI Space", ...vars });

/** The events of a chat stream until it ends, or until `until` says enough. */
async function events(r: Response, until?: (ev: Record<string, unknown>) => boolean): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const reader = r.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const l of lines) {
      if (!l.startsWith("data: ")) continue;
      const ev = JSON.parse(l.slice(6)) as Record<string, unknown>;
      out.push(ev);
      if (until?.(ev)) {
        await reader.cancel();
        return out;
      }
    }
  }
  return out;
}

const chat = (message: string) => fetch(`${fake.url}/api/agents/space/assistant/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message }) });
const text = (evs: Record<string, unknown>[]) => evs.map((e) => ((e.event as { delta?: { text?: string } } | undefined)?.delta?.text ?? "")).join("");

describe("the fake Space's chat (what Quick Chat's page follows)", () => {
  test("a reply streams as text deltas and ends with result and done, the run named in X-Run-Id", async () => {
    const r = await chat("hi");
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    const id = r.headers.get("x-run-id")!;
    expect(id).toMatch(/^run-/);
    const evs = await events(r);
    expect(evs[0]).toMatchObject({ type: "system", subtype: "init" });
    expect(text(evs)).toContain("You wrote: “hi”");
    expect(evs.at(-2)).toMatchObject({ type: "result" });
    expect(evs.at(-1)).toEqual({ type: "done" });
    // Reattaching after the last event seen replays only what came after it.
    const again = await events(await fetch(`${fake.url}/api/agents/space/assistant/runs/${id}/events?after=${evs.length - 1}`));
    expect(again).toEqual([{ type: "done" }]);
    const sessions = (await (await fetch(`${fake.url}/api/agents/space/assistant/sessions`)).json()) as { sessions: unknown[] };
    expect(sessions.sessions.length).toBeGreaterThan(0);
  });

  test("an approval waits for the answer, then the turn goes on", async () => {
    const r = await chat("clean up, needs approval");
    const id = r.headers.get("x-run-id")!;
    const first = await events(r, (e) => e.type === "approval_request");
    expect(first.at(-1)).toMatchObject({ type: "approval_request", id: "req1", tool: "Bash" });
    const ok = await fetch(`${fake.url}/api/agents/space/assistant/runs/${id}/approvals/req1`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "allow" }) });
    expect(ok.status).toBe(200);
    const rest = await events(await fetch(`${fake.url}/api/agents/space/assistant/runs/${id}/events?after=${first.length}`));
    expect(rest[0]).toEqual({ type: "approval_resolved", id: "req1", decision: "allow" });
    expect(text(rest)).toContain("the build folder is gone");
    expect(rest.at(-1)).toEqual({ type: "done" });
  });

  test("a slow reply takes a steer and ends on Stop", async () => {
    const r = await chat("slow please");
    const id = r.headers.get("x-run-id")!;
    const seen = await events(r, (e) => e.type === "stream_event");
    expect((await fetch(`${fake.url}/api/agents/space/assistant/runs/${id}/steer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "shorter" }) })).status).toBe(200);
    expect((await fetch(`${fake.url}/api/agents/space/assistant/runs/${id}/stop`, { method: "POST" })).status).toBe(200);
    const rest = await events(await fetch(`${fake.url}/api/agents/space/assistant/runs/${id}/events?after=${seen.length}`));
    expect(rest.some((e) => e.type === "steer" && e.text === "shorter")).toBe(true);
    expect(rest.at(-2)).toMatchObject({ type: "error", status: "stopped" });
    expect(rest.at(-1)).toEqual({ type: "done" });
  });

  test("an empty message is refused", async () => {
    expect((await chat("  ")).status).toBe(400);
  });
});

describe("inbox, notifications and tray against the fake Space", () => {
  test("a new thread is fresh after the first look; Mark as Read and Done take it off the unread list", async () => {
    fake.unread = 2;
    const client = new SpaceClient(fake.url, (url, init) => fetch(url, init));
    const m = new SpaceMonitor(client);
    const seen = new SeenRecord();
    await m.look();
    expect(m.live.inbox!.map((i) => i.thread)).toEqual(["t0", "t1"]);
    expect(seen.fresh("S", m.live.inbox!)).toEqual([]);
    fake.addThread({ thread: "new1", app: "ledger", title: "Ledger", text: "Rent is due", url: "/apps/ledger/" });
    await m.look();
    expect(m.live.unread).toBe(3);
    expect(seen.fresh("S", m.live.inbox!).map((i) => i.thread)).toEqual(["new1"]);
    await client.send("POST", "/api/inbox/mark", { threads: ["new1"], read: true });
    await client.send("POST", "/api/inbox/mark", { threads: ["t0"], read: true, done: true });
    expect(fake.writes.filter((w) => w.path === "/api/inbox/mark").at(-1)).toEqual({ method: "POST", path: "/api/inbox/mark", body: { threads: ["t0"], read: true, done: true } });
    await m.look();
    expect(m.live.unread).toBe(1);
    expect(m.live.inbox!.map((i) => i.thread)).toEqual(["t1"]);
    expect(m.live.running).toEqual([{ id: "r1", agent: "notes/writer", message: "Tidy up last week's meeting notes", session: "sess-r1" }]);
  });

  test("the tray: each Space with its state, running turns, unread threads, the Inbox; Quick Chat and Screenshot Order with their keys", async () => {
    fake.unread = 3;
    const ready = { conn: { id: "A", name: "Studio", url: fake.url, isDefault: true }, monitor: new SpaceMonitor(new SpaceClient(fake.url, (u, i) => fetch(u, i))) };
    await ready.monitor.look();
    const signin = { conn: { id: "B", name: "Office", url: "https://office.invalid", isDefault: false }, monitor: { status: { kind: "signin", via: "access" }, live: { unread: 0, open: 0, running: [] } } };
    const offline = { conn: { id: "C", name: "Lab", url: "https://lab.invalid", isDefault: false }, monitor: { status: { kind: "unreachable", detail: "x" }, live: { unread: 9, open: 9, running: [] } } };
    const busy = { conn: { id: "D", name: "Feeds", url: "https://feeds.invalid", isDefault: false }, monitor: { status: { kind: "ready" }, live: { unread: 240, open: 0, running: [] } } };
    const all = [ready, signin, offline, busy] as never[];
    const m = trayModel({ brand: "AI Space", i18n: { t: en }, connections: { all: () => all.map((s: { conn: { id: string } }) => s.conn) }, spaces: { selected: () => ready as never, get: (id) => all.find((s: { conn: { id: string } }) => s.conn.id === id) } }, { accelerator: "Option+Space" }, undefined, { accelerator: "Command+Shift+A" }, { accelerator: "Control+Command+J", running: false });
    // The title is the Space on show's count, as its Inbox tile: not another Space's 240 nor the offline one's last count.
    expect(m.title).toBe(String(ready.monitor.live.unread));
    expect(m.working).toBe(true);
    expect(m.tooltip).toContain(`${ready.monitor.live.unread + 240} unread`);
    // With that Space on show the title is its own count, capped.
    const shownBusy = trayModel({ brand: "AI Space", i18n: { t: en }, connections: { all: () => all.map((s: { conn: { id: string } }) => s.conn) }, spaces: { selected: () => busy as never, get: (id) => all.find((s: { conn: { id: string } }) => s.conn.id === id) } });
    expect(shownBusy.title).toBe("99+");
    const noop = () => {};
    const items = trayTemplate(m, { open: noop, select: noop, signIn: noop, run: noop, thread: noop, inbox: noop, quickChat: noop, quickOrder: noop, liveDesk: noop, startLocal: noop, localSettings: noop, preferences: noop, quit: noop });
    const labels = items.map((i) => i.label ?? i.type);
    expect(labels[0]).toBe("Spaces");
    expect(labels).toContain("Studio");
    expect(labels).toContain("    1 working");
    expect(labels).toContain("    ↻ Tidy up last week's meeting notes");
    expect(labels.filter((l) => String(l).startsWith("    ● ")).length).toBeLessThanOrEqual(4);
    expect(labels).toContain(`    Inbox (${ready.monitor.live.unread} unread)`);
    expect(labels).toContain("    Sign In…");
    expect(labels).toContain("    Offline");
    expect(labels.slice(-8)).toEqual(["Quick Chat", "Screenshot Order…", "Start Live Desk", "Open AI Space", "separator", "Settings…", "separator", "Quit AI Space"]);
    expect(items.find((i) => i.label === "Quick Chat")).toMatchObject({ accelerator: "Option+Space", registerAccelerator: false });
    expect(items.find((i) => i.label === "Screenshot Order…")).toMatchObject({ accelerator: "Command+Shift+A", registerAccelerator: false });
    expect(items.find((i) => i.label === "Start Live Desk")).toMatchObject({ accelerator: "Control+Command+J", registerAccelerator: false });
    // While a session runs the item ends it, with no shortcut beside it (the shortcut there interrupts).
    const running = trayModel({ brand: "AI Space", i18n: { t: en }, connections: { all: () => [] }, spaces: { selected: () => undefined, get: () => undefined } }, null, undefined, null, { accelerator: "Control+Command+J", running: true });
    expect(running.liveDesk).toEqual({ label: "Stop Live Desk" });
    // No Space on this computer: no line for it.
    expect(m.local).toBeUndefined();
  });

  test("the tray: this computer's Space, with Start only while the client's own Server is stopped", () => {
    const ctx = { brand: "AI Space", i18n: { t: en }, connections: { all: () => [] }, spaces: { selected: () => undefined, get: () => undefined } };
    const view = (o: Partial<LocalSpaceView>): LocalSpaceView => ({ kind: "managed", running: false, update: { state: "current" }, ...o });
    let started = 0;
    let opened = 0;
    const acts = { open: () => {}, select: () => {}, signIn: () => {}, run: () => {}, thread: () => {}, inbox: () => {}, quickChat: () => {}, quickOrder: () => {}, liveDesk: () => {}, startLocal: () => void started++, localSettings: () => void opened++, preferences: () => {}, quit: () => {} };
    const stopped = trayTemplate(trayModel(ctx, null, view({})), acts);
    expect(stopped.slice(0, 3).map((i) => i.label ?? i.type)).toEqual(["This computer's Space: stopped", "Start This Computer's Space", "separator"]);
    (stopped[1]!.click as () => void)();
    expect(started).toBe(1);
    // The status line opens Settings at This Computer's Space.
    (stopped[0]!.click as () => void)();
    expect(opened).toBe(1);
    expect(trayModel(ctx, null, view({ running: true })).local).toEqual({ status: "This computer's Space: running" });
    // From source, or not the client's: the line, never Start.
    expect(trayModel(ctx, null, view({ kind: "source" })).local).toEqual({ status: "This computer's Space: stopped" });
    expect(trayModel(ctx, null, view({ kind: "foreign", running: true })).local).toEqual({ status: "This computer's Space: running" });
    expect(trayModel(ctx, null, view({ update: { state: "updating", version: "1" } })).local).toEqual({ status: "This computer's Space: updating…" });
    expect(trayModel(ctx, null, view({ kind: "none" })).local).toBeUndefined();
    expect(trayModel(ctx, null, { ...view({}), loading: true }).local).toBeUndefined();
  });
});
