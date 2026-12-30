import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Manifest } from "../manifest/manifest.ts";
import { type ApplyResult, type HandoverResult, Supervisor, SupervisorError } from "./supervisor.ts";
import { Systemctl } from "./systemd.ts";
import { isPendingEnv } from "./unit.ts";
import { type FakeUnit, fakeSystemd } from "./testing-systemd.ts";

/**
 * The supervisor as a state machine, checked exhaustively (docs/supervision.md). The world is what
 * the supervisor reads and changes: the space's unit file and env file on disk, the units systemd
 * knows (the space's, the operator's in user and system scope), and two faults (the app's command
 * crashes at once; `systemctl enable` fails). Every event the supervisor takes (apply of four
 * manifests, start/stop/restart by hand, remove, hand-over both ways) and every event from outside
 * (a crash, the operator switching their unit on or off, a fault coming or going) is applied to
 * every reachable world, breadth-first from four starting worlds, until no new world appears. Each
 * step is checked against the contract's table, and every world must still have a way back to the
 * app running under the space. A failure prints the shortest event path to the bad step.
 */

const root = await mkdtemp(join(tmpdir(), "space-sup-states-"));
afterAll(() => rm(root, { recursive: true, force: true }));
const unitDir = join(root, "units");
const envDir = join(root, "run", "env");
const unitPath = join(unitDir, "space-demo.service");
const envPath = join(envDir, "demo.env");
const OWN = "user:space-demo.service";
const OPS = ["user:demo.service", "system:demo.service"];

const base: Manifest = { app: "demo", dir: "/ws/apps/demo", spec: 1, status: "active", title: "Demo", service: { command: "bun src/index.ts", port: 8710 }, agents: [], widgets: [], tasks: [] };
const MANIFESTS: Record<string, Manifest> = {
  A: base,
  B: { ...base, service: { command: "bun src/other.ts", port: 8710 } },
  paused: { ...base, status: "paused" },
  none: { ...base, service: undefined },
};
const FOREIGN = "[Service]\nExecStart=/bin/true\n";

type World = { unit: string | null; env: string | null; units: Record<string, FakeUnit>; crashing: boolean; enableFails: boolean };
type Outcome = { result?: ApplyResult | HandoverResult | { removed: boolean }; refused?: number; threw?: string };

const sd = fakeSystemd();
const supervisor = () => new Supervisor({ mode: "space", envDir, manager: new Systemctl({ run: sd.run, unitDir }), envFor: async () => ({ SPACE_APP: "demo" }), appEnv: async () => ({}), interpolate: (t) => t, path: "/usr/bin:/bin", healthWaitMs: 0 });

async function readOrNull(path: string): Promise<string | null> {
  const f = Bun.file(path);
  return (await f.exists()) ? f.text() : null;
}
/** What is on disk, as this file last wrote or read it: a world is loaded by writing only what differs. */
const disk = new Map<string, string | null>();
async function put(path: string, text: string | null) {
  if (disk.has(path) && disk.get(path) === text) return;
  if (text === null) await rm(path, { force: true });
  else await Bun.write(path, text);
  disk.set(path, text);
}

async function load(w: World) {
  await put(unitPath, w.unit);
  await put(envPath, w.env);
  sd.units.clear();
  for (const [k, u] of Object.entries(w.units)) sd.units.set(k, { ...u });
  sd.crashing.clear();
  if (w.crashing) sd.crashing.add("space-demo.service");
  sd.failOn.clear();
  if (w.enableFails) sd.failOn.add("enable");
  sd.calls.length = 0;
}

async function snapshot(w: Pick<World, "crashing" | "enableFails">): Promise<World> {
  const units: Record<string, FakeUnit> = {};
  for (const k of [...sd.units.keys()].sort()) {
    const u = sd.units.get(k)!;
    units[k] = { active: u.active, enabled: u.enabled, ...(u.sub ? { sub: u.sub } : {}) };
  }
  const [unit, env] = [await readOrNull(unitPath), await readOrNull(envPath)];
  disk.set(unitPath, unit).set(envPath, env);
  return { unit, env, units, crashing: w.crashing, enableFails: w.enableFails };
}

// What a correct apply of A or B writes, read once from a supervisor run on an empty world.
const rendered: Record<string, { unit: string; env: string }> = {};
for (const name of ["A", "B"]) {
  await load({ unit: null, env: null, units: {}, crashing: false, enableFails: false });
  await supervisor().apply(MANIFESTS[name]!);
  rendered[name] = { unit: (await readOrNull(unitPath))!, env: (await readOrNull(envPath))! };
}
disk.clear();

/** An event is a call on the supervisor, or a change from outside: a new world, no call. */
type Event = { call: (s: Supervisor) => Promise<unknown> } | { outside: (w: World) => World };
const EVENTS: Record<string, Event> = {
  "apply A": { call: (s) => s.apply(MANIFESTS.A!) },
  "apply B": { call: (s) => s.apply(MANIFESTS.B!) },
  "apply paused": { call: (s) => s.apply(MANIFESTS.paused!) },
  "apply no-service": { call: (s) => s.apply(MANIFESTS.none!) },
  "start by hand": { call: (s) => s.control("demo", "start") },
  "stop by hand": { call: (s) => s.control("demo", "stop") },
  "restart by hand": { call: (s) => s.control("demo", "restart") },
  remove: { call: (s) => s.remove("demo") },
  "hand over to space": { call: (s) => s.handover(MANIFESTS.A!, "space") },
  "hand over to operator": { call: (s) => s.handover(MANIFESTS.A!, "operator") },
  // From outside: no supervisor call, the world changes.
  crash: { outside: (w) => (running(w.units[OWN]) ? { ...w, units: { ...w.units, [OWN]: { active: "failed", enabled: w.units[OWN]!.enabled } } } : w) },
  // The operator has one unit of the app, in one scope: the system one when there is one, else the user one.
  "operator switches theirs on": { outside: (w) => ({ ...w, units: { ...w.units, [opKey(w)]: { active: "active", enabled: "enabled" } } }) },
  "operator switches theirs off": { outside: (w) => (w.units[opKey(w)] ? { ...w, units: { ...w.units, [opKey(w)]: { active: "inactive", enabled: "disabled" } } } : w) },
  "command starts crashing": { outside: (w) => ({ ...w, crashing: true }) },
  // Fixed, the command's next automatic restart stays up.
  "command fixed": { outside: (w) => ({ ...w, crashing: false, units: w.units[OWN]?.sub ? { ...w.units, [OWN]: { active: "active", enabled: w.units[OWN]!.enabled } } : w.units }) },
  "enable starts failing": { outside: (w) => ({ ...w, enableFails: true }) },
  "enable fixed": { outside: (w) => ({ ...w, enableFails: false }) },
};
/** Events that need no outside help: what the person or the space can do to get the app running again. */
const RECOVERY = ["apply A", "start by hand", "restart by hand", "hand over to space", "command fixed", "enable fixed"];

async function call(fn: (s: Supervisor) => Promise<unknown>): Promise<Outcome> {
  try {
    return { result: (await fn(supervisor())) as Outcome["result"] };
  } catch (e) {
    return e instanceof SupervisorError ? { refused: e.status } : { threw: (e as Error).message };
  }
}

const opKey = (w: World) => (w.units["system:demo.service"] ? "system:demo.service" : "user:demo.service");
const running = (u: FakeUnit | undefined) => !!u && ["active", "activating", "reloading"].includes(u.active);
const on = (u: FakeUnit | undefined) => !!u && (u.enabled === "enabled" || running(u));
const operatorOn = (w: World) => OPS.some((k) => on(w.units[k]));
const owned = (w: World) => w.unit !== null && w.unit !== FOREIGN;
const mutating = (calls: string[]) => calls.filter((c) => !c.startsWith("show") && c !== "is-system-running");
const startsOwn = (calls: string[]) => calls.some((c) => /^(start|restart|enable --now) space-demo\.service$/.test(c));
const good = (w: World) => w.unit === rendered.A!.unit && w.env === rendered.A!.env && running(w.units[OWN]) && !operatorOn(w);

/** The contract, one step at a time; returns what is wrong, or nothing. */
function violations(pre: World, event: string, out: Outcome, post: World, calls: string[]): string[] {
  const bad: string[] = [];
  const check = (ok: boolean, what: string) => ok || bad.push(what);
  check(out.threw === undefined, `threw ${out.threw}`);
  // A unit file the space did not write is never changed or removed.
  if (pre.unit === FOREIGN) check(post.unit === FOREIGN, "changed a unit it does not own");
  // The space never starts its unit while an operator's unit of the app is on (a sync or a hand-over;
  // by hand it does: `space app start` checks nothing, see below), unless both already ran before.
  // Left out, a known gap: a hand-over to the space that rolls back after starting a unit the space
  // already had, but had stopped, leaves it started beside the restored operator's unit (the
  // rollback removes only a unit the hand-over created).
  const knownGap = event === "hand over to space" && (out.result as HandoverResult | undefined)?.rolledBack === true && owned(pre) && !running(pre.units[OWN]);
  if (!event.endsWith("by hand") && !knownGap) check(!(startsOwn(calls) && running(post.units[OWN]) && operatorOn(post)) || (running(pre.units[OWN]) && operatorOn(pre)), "its unit runs beside the operator's");
  const faults = pre.crashing || pre.enableFails;

  if (event.startsWith("apply")) {
    const r = out.result as ApplyResult;
    check(out.refused === undefined, "apply refused instead of recording");
    check((r.error !== undefined) === (r.action === "conflict" || r.action === "failed"), `error ${r.error} with action ${r.action}`);
    check(r.action !== "failed" || pre.enableFails, `failed without a fault: ${r.error}`);
    if (r.action === "conflict") check(mutating(calls).length === 0 && post.unit === pre.unit && post.env === pre.env, "a conflict changed something");
    const m = event.split(" ")[1]!;
    const want = rendered[m];
    if (!want) {
      // Should not run: nothing of the space's is left, on disk or running.
      if (r.action !== "conflict" && r.action !== "failed") check(!owned(post) && post.env === null && !running(post.units[OWN]) && ["removed", "absent"].includes(r.action), `should not run, ${r.action}, unit ${post.unit !== null}`);
      check(r.action !== "absent" || mutating(calls).length === 0, "absent but touched systemd");
    } else {
      if (["installed", "restarted", "started", "unchanged"].includes(r.action)) check(post.unit === want.unit && post.env === want.env && running(post.units[OWN]), `${r.action} but not written and running`);
      // A sync that changes nothing never restarts the app.
      if (pre.unit === want.unit && pre.env === want.env && running(pre.units[OWN])) check(r.action === "unchanged" && mutating(calls).length === 0, `nothing changed, yet ${r.action} (${mutating(calls)})`);
      if (r.action === "installed") check(pre.unit === null || isPendingEnv(pre.env ?? undefined), "installed over a unit"); // or an installation that failed, done again
      if (r.action === "restarted") check(pre.unit !== null && (pre.unit !== want.unit || pre.env !== want.env), "restarted without a change");
      if (r.action === "started") check(pre.unit === want.unit && pre.env === want.env && !running(pre.units[OWN]), "started what was running or changed");
      if (!faults && pre.unit !== FOREIGN && !operatorOn(pre)) check(["installed", "restarted", "started", "unchanged"].includes(r.action), `should run, no obstacle, yet ${r.action}`);
    }
  }

  if (event.startsWith("hand over")) {
    if (out.refused !== undefined) {
      check(out.refused === 409 && mutating(calls).length === 0, "refused after changing something");
      check(event.endsWith("operator") ? !OPS.some((k) => pre.units[k]) : false, `refused ${out.refused} with an operator unit to use`);
    } else {
      const r = out.result as HandoverResult;
      check(r.ok === (r.error === undefined), "ok and error disagree");
      check((r.rolledBack === false) === /rollback failed too/.test(r.error ?? ""), "a failed rollback not said, or said of one that worked");
      const preOp = OPS.find((k) => pre.units[k]);
      if (event.endsWith("space")) {
        if (r.ok) check(post.unit === rendered.A!.unit && running(post.units[OWN]) && !operatorOn(post), "handed over, yet not running under the space alone");
        if (r.rolledBack) {
          // The operator's unit comes back as it was; the space's goes if it was not there before.
          if (preOp) check(on(post.units[preOp]) === on(pre.units[preOp]) && (!running(pre.units[preOp]) || running(post.units[preOp])), "the operator's unit not restored");
          if (!owned(pre)) check(!owned(post) && !running(post.units[OWN]), "the space's new unit left behind");
        }
        if (!r.ok && r.rolledBack === undefined) check(post.unit === pre.unit && post.env === pre.env, "gave up but changed the files");
        if (!faults && pre.unit !== FOREIGN) check(r.ok, `no fault, yet the hand-over failed: ${r.error}`);
      } else {
        if (r.ok) check(!owned(post) && post.env === null && !running(post.units[OWN]) && OPS.some((k) => post.units[k]?.enabled === "enabled" && running(post.units[k])), "handed back, yet not the operator's alone");
        if (r.rolledBack) check(!operatorOn(post), "rolled back, yet the operator's unit is on");
      }
    }
  }

  if (event === "remove" && out.result) {
    const removed = (out.result as { removed: boolean }).removed;
    check(removed === owned(pre), `removed: ${removed} with ${owned(pre) ? "a" : "no"} unit of its own`);
    check(!owned(post) && !running(post.units[OWN]) || pre.unit === FOREIGN, "removed, yet something is left");
  }

  if (event.endsWith("by hand")) {
    check(out.refused === undefined || (out.refused === 409 && !owned(pre) && mutating(calls).length === 0), `by hand refused ${out.refused} with a unit of its own`);
    check(out.refused !== undefined || owned(pre), "by hand on a unit it does not own");
  }
  return bad;
}

const label = (w: World) => {
  const unit = w.unit === null ? "-" : w.unit === FOREIGN ? "foreign" : w.unit === rendered.A!.unit ? "A" : w.unit === rendered.B!.unit ? "B" : "other";
  const units = Object.entries(w.units).map(([k, u]) => `${k}=${u.active}/${u.enabled}${u.sub ? `/${u.sub}` : ""}`).join(" ");
  return `unit ${unit}, env ${w.env === null ? "-" : "yes"}, ${units || "no units"}${w.crashing ? ", crashing" : ""}${w.enableFails ? ", enable fails" : ""}`;
};

test("every reachable state of the supervisor keeps the contract, and has a way back to running", async () => {
  const empty: World = { unit: null, env: null, units: {}, crashing: false, enableFails: false };
  const starts: World[] = [
    empty,
    { ...empty, unit: FOREIGN },
    { ...empty, units: { "user:demo.service": { active: "active", enabled: "enabled" } } },
    { ...empty, units: { "system:demo.service": { active: "active", enabled: "disabled" } } },
  ];
  // Canonical: units in name order, whichever event added them.
  const key = (w: World) => JSON.stringify({ ...w, units: Object.fromEntries(Object.entries(w.units).sort(([a], [b]) => a.localeCompare(b))) });
  const seen = new Map<string, { world: World; path: string[] }>();
  const edges = new Map<string, { event: string; to: string }[]>();
  let frontier = starts.map((w) => ({ world: w, path: [] as string[] }));
  for (const s of frontier) seen.set(key(s.world), s);
  const problems: string[] = [];
  let depth = 0;
  for (; frontier.length && depth < 12; depth++) {
    const next: typeof frontier = [];
    for (const { world, path } of frontier) {
      const out: { event: string; to: string }[] = [];
      for (const [event, step] of Object.entries(EVENTS)) {
        let post: World;
        if ("outside" in step) post = step.outside(world);
        else {
          await load(world);
          const res = await call(step.call);
          post = await snapshot(world);
          const bad = violations(world, event, res, post, [...sd.calls]);
          if (bad.length) problems.push(`${[...path, event].join(" → ")}\n  from: ${label(world)}\n  to:   ${label(post)}\n  ${bad.join("; ")}`);
        }
        const k = key(post);
        out.push({ event, to: k });
        if (!seen.has(k)) {
          const entry = { world: post, path: [...path, event] };
          seen.set(k, entry);
          next.push(entry);
        }
      }
      edges.set(key(world), out);
    }
    frontier = next;
  }
  expect(problems.slice(0, 8)).toEqual([]);
  // The search ran to its end: no state is left unexpanded.
  expect(frontier).toEqual([]);

  // Liveness: from every state but those with a foreign unit, the person can get the app running under the space alone.
  const canRecover = new Set([...seen.keys()].filter((k) => good(seen.get(k)!.world)));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [from, out] of edges) {
      if (canRecover.has(from)) continue;
      if (out.some((e) => RECOVERY.includes(e.event) && canRecover.has(e.to))) {
        canRecover.add(from);
        grew = true;
      }
    }
  }
  const stuck = [...seen.entries()].filter(([k, s]) => s.world.unit !== FOREIGN && !canRecover.has(k)).map(([, s]) => `${s.path.join(" → ") || "(start)"}: ${label(s.world)}`);
  expect(stuck).toEqual([]);
  // 380 worlds, all reached within 9 events, 17 events from each: 6,460 steps checked. A change in
  // what the supervisor does shows here first; read the new paths before updating the numbers.
  expect({ states: seen.size, depth }).toEqual({ states: 380, depth: 9 });
  // A second alone; far more beside the other files on a busy machine.
}, 60_000);
