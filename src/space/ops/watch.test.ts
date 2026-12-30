import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { Task } from "../scheduler/types.ts";
import { createOpsRoutes } from "./api.ts";
import type { PeerState, ServiceState } from "./samples.ts";
import { OpsStore } from "./store.ts";
import { type HostResources, type OpsAnswer, type OpsView, opsView } from "./types.ts";
import { type OpsNotice, OpsWatch } from "./watch.ts";

const T0 = Date.parse("2026-12-26T08:00:00.000Z");
const FIVE = 5 * 60_000;

function space(over: { outbound?: boolean; reported?: boolean } = {}) {
  const sent: OpsNotice[] = [], state = { now: T0, services: [] as ServiceState[], tasks: [] as Task[], peers: [] as (PeerState & { ops?: OpsView })[], disk: 50, hostFails: false };
  const store = new OpsStore(new Database(":memory:"));
  const watch = new OpsWatch(store, {
    services: async () => state.services,
    tasks: () => state.tasks,
    runs: () => [],
    host: async (now): Promise<HostResources> => {
      if (state.hostFails) throw new Error("no figures");
      return { sampledAt: new Date(now).toISOString(), disk: { usedBytes: state.disk, totalBytes: 100, percent: state.disk } };
    },
    peers: () => state.peers,
    checks: () => [],
    readCheck: async () => ({}),
    backups: true,
    outbound: () => over.outbound ?? true,
    reported: () => over.reported ?? false,
    send: async (n) => void sent.push(n),
    now: () => state.now,
    log: () => {},
  });
  const scan = async (times = 1) => {
    for (let i = 0; i < times; i++) {
      await watch.scan();
      state.now += FIVE;
    }
  };
  /** The titles sent since the last call. */
  const news = () => sent.splice(0).map((n) => n.title);
  return { state, store, watch, scan, news, sent };
}
const service = (health: string, app = "notes"): ServiceState => ({ app, title: app, status: "active", health });
const failing = (id = "notes/sync", errors = 5) => {
  const [app, name] = id.split("/");
  return { id, app, name, enabled: true, orphaned: false, overrides: {}, timeoutMs: 1000, createdAt: 0, state: { consecutiveErrors: errors, lastStatus: errors ? "error" : "ok", lastRunAt: T0, lastError: "exit 1" } } as unknown as Task;
};

test("a service is a problem at the third miss and over at the second good answer; each is said once", async () => {
  const s = space();
  s.state.services = [service("down")];
  await s.scan(2);
  expect(s.watch.view().problems).toEqual([]);
  await s.scan(3);
  expect(s.news()).toEqual(["notes is not answering"]);
  expect(s.watch.view().problems).toMatchObject([{ check: "service:notes", code: "service_down", openedAt: "2026-12-26T08:10:00.000Z" }]);
  s.state.services = [service("ok")];
  await s.scan();
  expect(s.news()).toEqual([]);
  await s.scan();
  expect(s.news()).toEqual(["Over: notes is not answering"]);
  expect(s.watch.view()).toMatchObject({ problems: [], recent: [{ check: "service:notes" }] });
});

test("one miss between good answers opens nothing", async () => {
  const s = space();
  for (const h of ["down", "down", "ok", "down", "down"]) {
    s.state.services = [service(h)];
    await s.scan();
  }
  expect(s.watch.view().problems).toEqual([]);
});

test("an open problem survives a restart, and what is no longer there closes without news", async () => {
  const s = space();
  s.state.tasks = [failing()];
  await s.scan();
  expect(s.news()).toEqual(["notes / sync failed 5 times in a row"]);
  s.state.tasks = [failing("notes/sync", 6)];
  await s.scan();
  expect(s.news()).toEqual([]);
  expect(s.watch.view().problems).toMatchObject([{ value: 6 }]);
  s.state.tasks = [];
  await s.scan();
  expect(s.watch.view().problems).toEqual([]);
  expect(s.news()).toEqual([]);
});

test("a source that does not answer leaves its problems as they are", async () => {
  const s = space();
  s.state.disk = 95;
  await s.scan();
  expect(s.news()).toEqual(["The data disk is 95% full"]);
  s.state.hostFails = true;
  await s.scan(3);
  expect(s.watch.view().problems).toMatchObject([{ check: "host:disk" }]);
  expect(s.news()).toEqual([]);
});

test("many at once are one message; an ignored check and one reported elsewhere are listed, not sent", async () => {
  const s = space();
  s.state.tasks = ["a/x", "b/x", "c/x", "d/x"].map((id) => failing(id));
  s.store.mark("task:e/x", "ignored", true, T0);
  s.state.tasks.push(failing("e/x"));
  await s.scan();
  expect(s.sent).toHaveLength(1);
  expect(s.sent[0]).toMatchObject({ title: "4 new problems", text: expect.not.stringContaining("e / x") });
  expect(s.watch.view().problems.map((p) => p.ignored ?? false)).toEqual([false, false, false, false, true]);
  const told = space({ reported: true });
  told.state.tasks = [failing()];
  await told.scan();
  expect(told.news()).toEqual([]);
  expect(told.watch.view().problems).toHaveLength(1);
});

test("the count for the desk pet: a peer's problems too, not what is ignored nor how a peer sees its own peers", async () => {
  const other = space();
  other.state.services = [service("down", "blog")];
  other.state.peers = [{ name: "far", health: "down" }];
  await other.scan(3);
  expect(other.watch.view().problems.map((p) => p.kind).toSorted()).toEqual(["peer", "service"]);
  const s = space();
  s.state.services = [service("down")];
  s.state.peers = [{ name: "david", health: "ok", ops: other.watch.view() }];
  await s.scan(3);
  expect(s.watch.openProblems()).toBe(2);
  s.store.mark("service:notes", "ignored", true, T0);
  expect(s.watch.openProblems()).toBe(1);
});

test("notifications off: found all the same", async () => {
  const s = space();
  s.store.saveSettings({ notify: false });
  s.state.disk = 95;
  await s.scan();
  expect(s.news()).toEqual([]);
  expect(s.watch.view()).toMatchObject({ outbound: false, problems: [{ check: "host:disk" }] });
});

test("a machine with a channel passes on the news of a peer that has none, once, and of no peer that has one", async () => {
  const far = space({ outbound: false });
  far.state.disk = 97;
  await far.scan();
  const hub = space();
  const peer = (over: Partial<OpsView> = {}) => [{ name: "david", health: "ok" as const, ops: { ...far.watch.view(), ...over } }];
  hub.state.peers = peer();
  await hub.scan(2);
  expect(hub.news()).toEqual(["david: The data disk is 97% full"]);
  far.state.disk = 60;
  await far.scan(2);
  hub.state.peers = peer();
  await hub.scan(2);
  expect(hub.news()).toEqual(["Over: david: The data disk is 97% full"]);
  // One with a channel of its own says it itself.
  far.state.disk = 97;
  await far.scan();
  hub.state.peers = peer({ outbound: true });
  await hub.scan();
  expect(hub.news()).toEqual([]);
  // Ignored here: listed as such, not passed on.
  hub.store.mark("david/host:disk", "ignored", true, T0);
  hub.state.peers = peer();
  await hub.scan();
  expect(hub.news()).toEqual([]);
  expect(hub.watch.machines()[0]!.ops!.problems).toMatchObject([{ check: "host:disk", ignored: true }]);
});

test("a peer's view reads back as it was sent, and one that is not a view is refused", async () => {
  const s = space();
  s.state.disk = 95;
  await s.scan();
  const sent = JSON.parse(JSON.stringify(s.watch.view()));
  expect(JSON.parse(JSON.stringify(opsView(sent, "ops")))).toEqual(sent);
  expect(() => opsView({ problems: "none" }, "ops")).toThrow();
});

test("the routes: apps may read, only the owner changes, bad input is named", async () => {
  const s = space();
  const routes = createOpsRoutes({ watch: s.watch, name: "mac", token: "op", appForToken: async (t) => (t === "app" ? "pet" : undefined) });
  const call = (path: string, method: "GET" | "POST" | "PATCH", token: string, body?: unknown) =>
    routes[path]![method]!(Object.assign(new Request(`http://x${path}`, { method, headers: { authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) }), { params: {} }) as never, undefined as never) as Promise<Response>;
  expect((await call("/api/ops", "GET", "app")).status).toBe(200);
  expect((await call("/api/ops", "GET", "no")).status).toBe(401);
  expect((await call("/api/ops/checks", "PATCH", "app", { check: "service:notes", ignored: true })).status).toBe(401);
  for (const body of [{ check: "notes", ignored: true }, { check: "service:notes" }, { check: "service:notes", sleeps: true }, { check: "peer:mac", ignored: "yes" }]) {
    expect((await call("/api/ops/checks", "PATCH", "op", body)).status).toBe(400);
  }
  for (const body of [{ diskPercent: 20 }, { notify: 1 }, { disk: 90 }]) expect((await call("/api/ops/settings", "PATCH", "op", body)).status).toBe(400);
  const a = (await (await call("/api/ops/settings", "PATCH", "op", { diskPercent: 40 + 45, notify: false })).json()) as OpsAnswer;
  expect(a.settings).toEqual({ notify: false, diskPercent: 85, memoryPercent: 95, cpuPercent: 90 });
  s.state.disk = 86;
  expect(((await (await call("/api/ops/scan", "POST", "op")).json()) as OpsAnswer).problems).toMatchObject([{ check: "host:disk", threshold: 85 }]);
});
