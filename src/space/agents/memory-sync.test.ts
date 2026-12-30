import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Connection } from "../packages/connections.ts";
import { createConnectionPeerServe } from "../peers/connection-serve.ts";
import type { PeerScope } from "../peers/scopes.ts";
import { createPeerServeHandlers } from "../peers/serve.ts";
import { removeTemp } from "../testing.ts";
import { INDEX_HEADER } from "./memory.ts";
import { MEMORY_PEER_PATH, type MemoryPeer, MemorySync, conflictName, createMemoryPeerRoutes, putIfUnchanged, sha256, syncCheck, syncFiles } from "./memory-sync.ts";

const temps: string[] = [];
afterEach(async () => {
  for (const t of temps.splice(0)) await removeTemp(t);
});
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "memory-sync-"));
  temps.push(d);
  return d;
};

const fact = (name: string, body: string, extra = "") => `---\nname: ${name}\ndescription: about ${name}\n${extra}---\n${body}\n`;

/** Every route a peer would need but these tests never call. */
const unused = new Proxy({}, { get: (_t, path) => (typeof path === "string" ? { GET: () => new Response(), POST: () => new Response(), PATCH: () => new Response(), PUT: () => new Response(), DELETE: () => new Response() } : undefined) });

/**
 * A peer machine as the hub reaches it over a package connection: its memory directory behind the real peer
 * handlers (serve.ts) and the connection's scope check (connection-serve.ts), granting `scopes`.
 */
async function machine(name: string, opts: { scopes?: PeerScope[]; noRoutes?: boolean } = {}) {
  const dir = await tmp();
  const scopes = opts.scopes ?? ["panel", "memory"];
  const routes = createPeerServeHandlers({ name, panel: unused as never, agents: unused as never, ...(opts.noRoutes ? {} : { memory: createMemoryPeerRoutes({ dir, machine: name }) }) });
  const serve = createConnectionPeerServe({ routes, allows: (_id, scope) => scopes.includes(scope) });
  /** Runs once before the next request reaches the peer (an agent writing meanwhile). */
  let before: (() => Promise<void>) | undefined;
  const calls: string[] = [];
  const peer: MemoryPeer & { down?: boolean } = {
    name,
    request: async (path, init = {}) => {
      if (before) {
        const b = before;
        before = undefined;
        await b();
      }
      const method = (init.method ?? "GET").toUpperCase();
      calls.push(`${method} ${path}`);
      const headers = Object.entries(init.headers ?? {});
      const body = init.body ? new Response(init.body).body! : new ReadableStream<Uint8Array>({ start: (c) => c.close() });
      return serve({ id: `conn-${name}` } as Connection, { operation: "peer", method, path, headers }, body, new AbortController().signal);
    },
  };
  return {
    name,
    dir,
    peer,
    calls,
    beforeNext: (fn: () => Promise<void>) => void (before = fn),
    write: (file: string, text: string) => Bun.write(join(dir, file), text),
    read: (file: string) => Bun.file(join(dir, file)).text(),
    has: (file: string) => Bun.file(join(dir, file)).exists(),
    rm: (file: string) => rm(join(dir, file)),
  };
}

async function hub(peers: MemoryPeer[], opts: { git?: boolean } = {}) {
  const dir = await tmp();
  const data = await tmp();
  const logs: string[] = [];
  const make = () => new MemorySync({ dir, statePath: join(data, "memory-sync.json"), machine: "hub", peers: () => peers, git: opts.git ?? false, log: (l) => logs.push(l) });
  return {
    dir,
    data,
    logs,
    sync: make(),
    /** A new instance over the same state, as after a restart. */
    restart: make,
    write: (file: string, text: string) => Bun.write(join(dir, file), text),
    read: (file: string) => Bun.file(join(dir, file)).text(),
    has: (file: string) => Bun.file(join(dir, file)).exists(),
    rm: (file: string) => rm(join(dir, file)),
  };
}

/** The synced facts of a directory, name to text. */
async function facts(dir: string): Promise<Record<string, string>> {
  return Object.fromEntries([...(await syncFiles(dir)).values()].map((f) => [f.name, f.text]));
}

test("the check holds back machine-specific facts without machine:, and secrets always", () => {
  const machines = ["hub", "box", "mc"];
  expect(syncCheck(fact("Prefers Chinese", "Answer in Chinese."), machines)).toEqual([]);
  expect(syncCheck(fact("Apps", "Apps live in <workspace>/apps/x; the basic tier answers."), machines)).toEqual([]);
  expect(syncCheck(fact("Repo", "The checkout is /home/someone/code."), machines)).toEqual(["a home directory (/home/…), without machine:"]);
  expect(syncCheck(fact("Repo", "The checkout is /Users/someone/code."), machines)[0]).toContain("/Users/");
  expect(syncCheck(fact("Port", "The app answers on 127.0.0.1:9095."), machines)[0]).toContain("loopback port");
  expect(syncCheck(fact("Port", "Open localhost:3000."), machines)[0]).toContain("loopback port");
  expect(syncCheck(fact("Unit", "Restart it with systemctl --user restart ai-space."), machines)[0]).toContain("systemd");
  expect(syncCheck(fact("Unit", "The unit is ai-space.service."), machines)[0]).toContain("systemd");
  expect(syncCheck(fact("Mac", "It runs from a LaunchAgent, com.example.space.plist."), machines)[0]).toContain("LaunchAgent");
  expect(syncCheck(fact("Where", "The GPU is on box."), machines)).toEqual(['the machine name "box", without machine:']);
  // A name that is part of a word is not the machine; a two-letter name is not looked for.
  expect(syncCheck(fact("Where", "A boxed answer, the hubbub; mc is short."), machines)).toEqual([]);
  // machine: makes paths and names fine, never a secret.
  expect(syncCheck(fact("Repo", "/home/someone/code on box, port 127.0.0.1:9095", "machine: box\n"), machines)).toEqual([]);
  expect(syncCheck(fact("Key", "token: abcdefgh12345678", "machine: box\n"), machines)).toEqual(["a secret assigned a value"]);
  for (const secret of ["sk-ant-abcdefghijklmnopqrstu", "ghp_abcdefghijklmnopqrstuvwxyz0123", "AKIAABCDEFGHIJKLMNOP", "-----BEGIN OPENSSH PRIVATE KEY-----", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz", "password = hunter2hunter2", "OPENAI_API_KEY=qwertyuiop1234", '{"password": "hunter2secret"}', "Authorization: Token abcdef0123456789", "Cookie: sid=abcdef0123456789"]) {
    expect(syncCheck(fact("S", secret, "machine: box\n"), machines).length).toBe(1);
  }
  for (const plain of ["password: required", "token count: 1234567890", "max_tokens=128000000", "API_KEY=$OPENAI_API_KEY", "{ token: string; password?: string }"]) expect(syncCheck(fact("S", plain), machines)).toEqual([]);
});

test("a conflict copy is named after the machine and never taken twice", () => {
  expect(conflictName("prefers-zh.md", "box", () => false)).toBe("prefers-zh-box.md");
  const taken = new Set(["prefers-zh-box.md", "prefers-zh-box-2.md"]);
  expect(conflictName("prefers-zh.md", "box", (n) => taken.has(n))).toBe("prefers-zh-box-3.md");
  const long = `${"a".repeat(97)}.md`;
  expect(conflictName(long, "box", () => false)).toHaveLength(100);
  expect(conflictName(long, "box", () => false).endsWith("-box.md")).toBe(true);
});

test("the peer routes list, read, write and delete only synced facts, and only while unchanged", async () => {
  const dir = await tmp();
  const routes = createMemoryPeerRoutes({ dir, machine: "box" });
  const call = (method: "GET" | "PUT" | "DELETE", file: string | undefined, body?: unknown, query = "") => {
    const path = file === undefined ? MEMORY_PEER_PATH : `${MEMORY_PEER_PATH}/:file`;
    const req = Object.assign(new Request(`http://peer.invalid${MEMORY_PEER_PATH}${file ? `/${encodeURIComponent(file)}` : ""}${query}`, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), { params: file ? { file } : ({} as Record<string, string>) });
    return routes[path]![method]!(req);
  };
  await Bun.write(join(dir, "a.md"), fact("A", "one"));
  await mkdir(join(dir, "local"));
  await Bun.write(join(dir, "local", "mine.md"), fact("Mine", "here only"));
  await Bun.write(join(dir, "MEMORY.md"), "index");
  const list = await (await call("GET", undefined)).json();
  expect(list).toEqual({ ok: true, machine: "box", files: [{ name: "a.md", sha256: sha256(fact("A", "one")), size: fact("A", "one").length }] });
  expect(await (await call("GET", "a.md")).json()).toEqual({ ok: true, name: "a.md", text: fact("A", "one"), sha256: sha256(fact("A", "one")) });
  expect((await call("GET", "gone.md")).status).toBe(404);
  // Neither the index nor local/ nor a path is reachable.
  for (const name of ["MEMORY.md", "local/mine.md", "../x.md"]) {
    expect((await call("GET", name)).status).toBe(400);
    expect((await call("PUT", name, { text: "x", base: "" })).status).toBe(400);
  }
  // A write over a version the hub did not read is refused, with the current hash.
  const stale = await call("PUT", "a.md", { text: fact("A", "two"), base: sha256("something else") });
  expect(stale.status).toBe(409);
  expect(stale.headers.get("x-memory-sha256")).toBe(sha256(fact("A", "one")));
  expect((await call("PUT", "b.md", { text: "new", base: sha256("x") })).status).toBe(409);
  expect((await call("PUT", "a.md", { text: fact("A", "two"), base: sha256(fact("A", "one")) })).status).toBe(200);
  expect(await Bun.file(join(dir, "a.md")).text()).toBe(fact("A", "two"));
  // The peer's own index is generated after the write, for its own machine.
  expect(await Bun.file(join(dir, "MEMORY.md")).text()).toBe(`${INDEX_HEADER}\n- [A](a.md) — about A\n- [Mine](local/mine.md) — about Mine\n`);
  expect((await call("PUT", "a.md", { text: "x" })).status).toBe(400);
  expect((await call("DELETE", "a.md", undefined)).status).toBe(400);
  expect((await call("DELETE", "a.md", undefined, `?base=${sha256("old")}`)).status).toBe(409);
  expect((await call("DELETE", "a.md", undefined, `?base=${sha256(fact("A", "two"))}`)).status).toBe(200);
  expect(await Bun.file(join(dir, "a.md")).exists()).toBe(false);
});

test("a first round merges every machine's facts, then edits and deletions travel; index and local/ stay home", async () => {
  const a = await machine("alpha");
  const b = await machine("beta");
  const h = await hub([a.peer, b.peer]);
  await h.write("zh.md", fact("Prefers Chinese", "Answer in Chinese."));
  await a.write("tiers.md", fact("Tiers", "Use the basic tier for summaries."));
  await mkdir(join(a.dir, "local"));
  await a.write("local/secret-ish.md", fact("Local", "stays on alpha"));
  await a.write("MEMORY.md", "- hand written\n");
  await b.write("box-gpu.md", fact("GPU", "An RTX card.", "machine: beta\n"));

  const s1 = await h.sync.sync();
  expect(s1.peers.map((p) => [p.name, p.state])).toEqual([["alpha", "ok"], ["beta", "ok"]]);
  expect(s1.held).toEqual([]);
  // alpha came first: it has the hub's facts but not yet beta's; the second round brings them.
  await h.sync.sync();
  const all = { "box-gpu.md": fact("GPU", "An RTX card.", "machine: beta\n"), "tiers.md": fact("Tiers", "Use the basic tier for summaries."), "zh.md": fact("Prefers Chinese", "Answer in Chinese.") };
  expect(await facts(h.dir)).toEqual(all);
  expect(await facts(a.dir)).toEqual(all);
  expect(await facts(b.dir)).toEqual(all);
  expect(await h.has("local/secret-ish.md")).toBe(false);
  // Each machine's index is its own: beta's fact is listed on beta only.
  expect(await b.read("MEMORY.md")).toContain("- [GPU](box-gpu.md)");
  expect(await a.read("MEMORY.md")).not.toContain("box-gpu.md)");
  expect(await a.read("MEMORY.md")).toContain("1 more fact is about other machines: beta");
  expect(await a.read("MEMORY.md")).toContain("- [Local](local/secret-ish.md)");
  expect(await h.read("MEMORY.md")).not.toContain("local/");

  // An edit on beta reaches the hub in one round and alpha in the next.
  await b.write("zh.md", fact("Prefers Chinese", "Answer in Chinese; code stays English."));
  await h.sync.sync();
  expect(await h.read("zh.md")).toContain("code stays English");
  await h.sync.sync();
  expect(await a.read("zh.md")).toContain("code stays English");

  // A deletion on alpha travels the same way.
  await a.rm("tiers.md");
  await h.sync.sync();
  await h.sync.sync();
  expect(Object.keys(await facts(h.dir)).sort()).toEqual(["box-gpu.md", "zh.md"]);
  expect(await b.has("tiers.md")).toBe(false);
  expect(await h.read("MEMORY.md")).not.toContain("tiers.md");

  // Settled: a further round moves nothing.
  const quiet = await h.sync.sync();
  expect(quiet.peers.map((p) => p.pulled + p.pushed)).toEqual([0, 0]);
});

test("the same file changed on two machines keeps both: the peer's copy beside it, named after the peer", async () => {
  const a = await machine("alpha");
  const b = await machine("beta");
  const h = await hub([a.peer, b.peer]);
  await h.write("zh.md", fact("Prefers Chinese", "v1"));
  await h.sync.sync();
  await h.write("zh.md", fact("Prefers Chinese", "home edit"));
  await a.write("zh.md", fact("Prefers Chinese", "peer edit"));
  const s = await h.sync.sync();
  expect(s.conflicts).toEqual([{ file: "zh.md", copy: "zh-alpha.md", machine: "alpha", at: expect.any(Number) }]);
  expect(await h.read("zh.md")).toContain("home edit");
  expect(await h.read("zh-alpha.md")).toContain("peer edit");
  expect(await a.read("zh.md")).toContain("home edit");
  expect(h.logs.join("\n")).toContain("zh-alpha.md");
  await h.sync.sync();
  for (const m of [a, b]) expect(await m.read("zh-alpha.md")).toContain("peer edit");

  // Two machines that start with different files of one name: the later one's version is the copy.
  const c = await machine("gamma");
  const d = await machine("delta");
  const h2 = await hub([d.peer, c.peer]);
  await c.write("note.md", fact("Note", "written first"));
  await d.write("note.md", fact("Note", "written second"));
  await h2.sync.sync();
  expect(await h2.read("note.md")).toContain("written second");
  expect(await h2.read("note-gamma.md")).toContain("written first");
  expect(await c.read("note.md")).toContain("written second");

  // The person merges and deletes the copy: the conflict is done, the deletion travels.
  await h.rm("zh-alpha.md");
  const after = await h.sync.sync();
  expect(after.conflicts).toEqual([]);
  await h.sync.sync();
  expect(await a.has("zh-alpha.md")).toBe(false);
  expect(await b.has("zh-alpha.md")).toBe(false);
});

test("a conflict whose write to the peer fails keeps one copy, however many rounds it takes", async () => {
  const box = await machine("box");
  let refuse = true;
  const peer: MemoryPeer = { ...box.peer, request: async (path, init = {}) => (refuse && init.method === "PUT" ? new Response("disk full", { status: 500 }) : box.peer.request(path, init)) };
  const h = await hub([peer]);
  await h.write("fact.md", fact("Fact", "These words."));
  await box.write("fact.md", fact("Fact", "The other words."));
  for (let i = 0; i < 3; i++) await h.sync.sync();
  expect(Object.keys(await facts(h.dir)).sort()).toEqual(["fact-box.md", "fact.md"]);
  refuse = false;
  await h.sync.sync();
  await h.sync.sync();
  expect(await facts(box.dir)).toEqual(await facts(h.dir));
  expect(await h.read("fact.md")).toContain("These words.");
  expect(await h.read("fact-box.md")).toContain("The other words.");
});

test("an edit wins over a deletion on another machine, whichever side deleted", async () => {
  const a = await machine("alpha");
  const h = await hub([a.peer]);
  await h.write("x.md", fact("X", "v1"));
  await h.write("y.md", fact("Y", "v1"));
  await h.sync.sync();
  await h.rm("x.md");
  await a.write("x.md", fact("X", "peer edit"));
  await h.write("y.md", fact("Y", "home edit"));
  await a.rm("y.md");
  const s = await h.sync.sync();
  expect(s.conflicts).toEqual([]);
  expect(await h.read("x.md")).toContain("peer edit");
  expect(await a.read("y.md")).toContain("home edit");
});

test("a machine-specific or secret fact is held back, listed, and travels once fixed or approved", async () => {
  const a = await machine("alpha");
  const b = await machine("beta");
  const h = await hub([a.peer, b.peer]);
  await a.write("repo.md", fact("Repo", "The checkout is /home/someone/code."));
  await a.write("tagged.md", fact("Repo", "The checkout is /home/someone/code.", "machine: alpha\n"));
  await a.write("key.md", fact("Key", "api_key = abcdefgh12345678", "machine: alpha\n"));
  await h.write("unit.md", fact("Unit", "Restart with systemctl --user restart x."));
  const s = await h.sync.sync();
  // unit.md is held once, though it would have gone to two peers.
  expect(s.held.map((x) => [x.file, x.from]).sort()).toEqual([["key.md", "alpha"], ["repo.md", "alpha"], ["unit.md", "hub"]]);
  expect(s.held.find((x) => x.file === "repo.md")!.reasons).toEqual(["a home directory (/home/…), without machine:"]);
  // Held facts stay where they are; the tagged one travels.
  expect(await h.has("repo.md")).toBe(false);
  expect(await h.has("key.md")).toBe(false);
  expect(await a.has("unit.md")).toBe(false);
  expect(await h.read("tagged.md")).toContain("machine: alpha");
  await h.sync.sync();
  expect(await b.has("unit.md")).toBe(false);
  expect(await b.read("tagged.md")).toContain("machine: alpha");

  // Fixed on alpha: it travels on the next round.
  await a.write("repo.md", fact("Repo", "The checkout is in <workspace>/app-src/x."));
  // Approved on the hub: that version travels as it is.
  expect(await h.sync.approve("unit.md")).toBe(1);
  expect(await h.sync.approve("nothing.md")).toBe(0);
  const s2 = await h.sync.sync();
  expect(s2.held.map((x) => x.file)).toEqual(["key.md"]);
  expect(await h.read("repo.md")).toContain("<workspace>/app-src/x");
  expect(await a.read("unit.md")).toContain("systemctl");
  // An approval is of one version: a later change is checked again.
  await h.write("unit.md", fact("Unit", "Now systemctl --user restart y."));
  const s3 = await h.sync.sync();
  expect(s3.held.map((x) => [x.file, x.from]).sort()).toEqual([["key.md", "alpha"], ["unit.md", "hub"]]);
  expect(await a.read("unit.md")).toContain("restart x");
});

test("a peer without the scope, an older peer and a peer that is down are listed, and nothing breaks", async () => {
  const ok = await machine("alpha");
  const closed = await machine("beta", { scopes: ["panel"] });
  const old = await machine("gamma", { noRoutes: true });
  const down = await machine("delta");
  const peers = [ok.peer, closed.peer, old.peer, down.peer];
  const h = await hub(peers);
  await h.write("zh.md", fact("Zh", "Chinese"));
  const s = await h.sync.sync();
  expect(Object.fromEntries(s.peers.map((p) => [p.name, p.state]))).toEqual({ alpha: "ok", beta: "not-granted", gamma: "unsupported", delta: "ok" });
  expect(s.peers.find((p) => p.name === "beta")!.error).toContain("memory scope");
  expect(await ok.has("zh.md")).toBe(true);
  // While delta is down it is skipped and keeps its last line.
  down.peer.down = true;
  const before = s.peers.find((p) => p.name === "delta")!.at;
  await h.write("more.md", fact("More", "x"));
  const s2 = await h.sync.sync();
  expect(s2.peers.find((p) => p.name === "delta")!.at).toBe(before);
  expect(await down.has("more.md")).toBe(false);
  expect(down.calls.filter((c) => c.includes("more.md"))).toEqual([]);
  // Taken out of the peers it is listed no more.
  peers.pop();
  expect((await h.sync.sync()).peers.map((p) => p.name)).toEqual(["alpha", "beta", "gamma"]);
});

test("a file that changes on the peer between the list and the write is left for the next round", async () => {
  const a = await machine("alpha");
  const h = await hub([a.peer]);
  await h.write("x.md", fact("X", "v1"));
  await h.sync.sync();
  await h.write("x.md", fact("X", "our v2"));
  // The list goes through, then an agent on alpha writes before the hub's PUT arrives.
  const list = a.peer.request;
  let listed = false;
  a.peer.request = async (path, init) => {
    const r = await list(path, init);
    if (!listed && path === MEMORY_PEER_PATH) {
      listed = true;
      await a.write("x.md", fact("X", "their v2"));
    }
    return r;
  };
  const s = await h.sync.sync();
  expect(s.peers[0]).toMatchObject({ state: "ok", pushed: 0 });
  expect(await a.read("x.md")).toContain("their v2");
  // Next round: both changed since the base, a conflict kept on both sides.
  const s2 = await h.sync.sync();
  expect(s2.conflicts.map((c) => c.copy)).toEqual(["x-alpha.md"]);
  expect(await a.read("x.md")).toContain("our v2");
});

test("what a round learnt survives a restart, so a settled memory is not a conflict again", async () => {
  const a = await machine("alpha");
  const h = await hub([a.peer]);
  await h.write("x.md", fact("X", "v1"));
  await h.sync.sync();
  await a.write("x.md", fact("X", "their v2"));
  const again = h.restart();
  const s = await again.sync();
  expect(s.conflicts).toEqual([]);
  expect(await h.read("x.md")).toContain("their v2");
  expect(JSON.parse(await Bun.file(join(h.data, "memory-sync.json")).text())).toMatchObject({ version: 1, bases: { alpha: { "x.md": sha256(fact("X", "their v2")) } } });
  // A state file that does not decode is logged and started over.
  await Bun.write(join(h.data, "memory-sync.json"), "{ not json");
  const fresh = h.restart();
  await fresh.sync();
  expect(h.logs.join("\n")).toContain("starting from nothing");
});

test("a Space without peers does nothing; status says it is no hub", async () => {
  const h = await hub([]);
  const s = await h.sync.sync();
  expect(s.hub).toBe(false);
  expect(await readdir(h.dir)).toEqual([]);
  expect(await Bun.file(join(h.data, "memory-sync.json")).exists()).toBe(false);
});

test.skipIf(!Bun.which("git"))("the hub keeps a git history of the merged directory, one commit per round that changed it", async () => {
  const a = await machine("alpha");
  const h = await hub([a.peer], { git: true });
  await h.write("x.md", fact("X", "v1"));
  await a.write("y.md", fact("Y", "v1"));
  const s = await h.sync.sync();
  expect(s.commit).toMatch(/^[0-9a-f]{4,}$/);
  const log = async () => (await Bun.$`git log --format=%s`.cwd(h.dir).quiet().text()).trim().split("\n");
  expect(await log()).toEqual(["memory sync: alpha in 1 out 1"]);
  // The generated index is not history.
  expect((await Bun.$`git ls-files`.cwd(h.dir).quiet().text()).trim().split("\n").sort()).toEqual([".gitignore", "x.md", "y.md"]);
  await h.sync.sync();
  expect(await log()).toHaveLength(1);
  await a.write("y.md", fact("Y", "v2"));
  await h.sync.sync();
  expect(await log()).toEqual(["memory sync: alpha in 1 out 0", "memory sync: alpha in 1 out 1"]);
  // An edit of the hub's own agents is committed too, on the next round.
  await h.write("z.md", fact("Z", "here"));
  await h.sync.sync();
  expect((await log())[0]).toBe("memory sync: alpha in 0 out 1");
});

test("putIfUnchanged refuses a changed file, the index and an oversized write", async () => {
  const dir = await tmp();
  expect(await putIfUnchanged(dir, "a.md", "", "one")).toBe(true);
  expect(await putIfUnchanged(dir, "a.md", "", "two")).toBe(false);
  expect(await putIfUnchanged(dir, "a.md", sha256("one"), undefined)).toBe(true);
  expect(await putIfUnchanged(dir, "a.md", "", undefined)).toBe(true);
  await expect(putIfUnchanged(dir, "MEMORY.md", "", "x")).rejects.toThrow("not a synced memory file");
  await expect(putIfUnchanged(dir, "big.md", "", "x".repeat(1024 * 1024 + 1))).rejects.toThrow("larger than");
});
