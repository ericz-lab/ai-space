import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import { AppRegistry } from "../panel/registry.ts";
import { LayoutStore } from "../panel/layout.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import { loadManifest } from "../manifest/manifest.ts";
import { workspacePaths } from "../workspace.ts";
import { createAgentRoutes } from "./api.ts";
import { createMemoryRoutes } from "./memory-api.ts";
import { MemorySync, createMemoryPeerRoutes } from "./memory-sync.ts";
import { RunRegistry } from "./runs.ts";
import { SessionStore } from "./sessions.ts";

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "space-memory-"));
  const ws = workspacePaths(home);
  const notes = join(ws.apps, "notes");
  await Bun.write(join(notes, "space.yaml"), "name: notes\ntitle: Notes\nagents:\n  - { name: librarian, memory: app }\n  - { name: helper }\n  - { name: quiet, memory: none }\n");
  await Bun.write(join(ws.apps, "plain", "space.yaml"), "name: plain\n");
  const registry = new AppRegistry();
  for (const d of [notes, join(ws.apps, "plain")]) await registry.set(await loadManifest(d));
  return { home, ws, registry };
}

test("the memory routes list the scopes and read, write and delete files inside them only", async () => {
  const f = await fixture();
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createMemoryRoutes({ ws: f.ws, registry: f.registry, builtinShared: ["space/assistant", "space/director"] }) });
  const call = (method: string, path: string, body?: unknown) => fetch(new URL(path, server.url), { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
  try {
    const list = await (await call("GET", "/api/memory")).json();
    expect(list.scopes).toEqual([
      { scope: "shared", dir: join(f.home, "memory"), files: 0, agents: ["space/assistant", "space/director", "notes/helper"] },
      { scope: "app", app: "notes", title: "Notes", dir: join(f.home, "data", "notes", "memory"), files: 0, agents: ["notes/librarian"] },
    ]);
    // The index is generated from the facts, never written.
    expect((await call("PUT", "/api/memory/shared/MEMORY.md", { text: "- [Zh](prefers-zh.md) — answer in Chinese\n" })).status).toBe(400);
    expect((await call("DELETE", "/api/memory/shared/MEMORY.md")).status).toBe(400);
    expect((await call("PUT", "/api/memory/shared/prefers-zh.md", { text: "---\nname: Prefers Chinese\ndescription: language\n---\nAnswer in Chinese.\n" })).status).toBe(200);
    const shared = await (await call("GET", "/api/memory/shared")).json();
    expect(shared.files.map((x: { name: string }) => x.name)).toEqual(["MEMORY.md", "prefers-zh.md"]);
    expect(shared.files[1]).toMatchObject({ title: "Prefers Chinese", indexed: true });
    expect(shared.limits).toEqual({ indexLines: 200, indexChars: 12_000, fileBytes: 65_536 });
    expect(await (await call("GET", "/api/memory/shared/prefers-zh.md")).json()).toMatchObject({ ok: true, text: expect.stringContaining("Answer in Chinese.") });
    expect((await call("DELETE", "/api/memory/shared/prefers-zh.md")).status).toBe(200);
    expect((await (await call("GET", "/api/memory/shared/MEMORY.md")).json()).text).toBe("");
    // An app's own memory, and an app that has none listed once it holds a file.
    expect((await call("PUT", "/api/memory/apps/notes/fact.md", { text: "x" })).status).toBe(200);
    expect(await Bun.file(join(f.home, "data", "notes", "memory", "fact.md")).text()).toBe("x");
    await call("PUT", "/api/memory/apps/plain/seed.md", { text: "y" });
    expect((await (await call("GET", "/api/memory")).json()).scopes.map((s: { app?: string }) => s.app ?? "shared")).toEqual(["shared", "notes", "plain"]);
    // Out of the directory, links, unknown apps, bad bodies.
    expect((await call("GET", "/api/memory/shared/..%2F.env")).status).toBe(400);
    expect((await call("PUT", "/api/memory/shared/.hidden.md", { text: "x" })).status).toBe(400);
    await Bun.write(join(f.home, "secret.md"), "secret");
    await symlink(join(f.home, "secret.md"), join(f.home, "memory", "link.md"));
    const linked = await call("GET", "/api/memory/shared/link.md");
    expect(linked.status).toBe(400);
    expect(await linked.text()).not.toContain("secret\"");
    expect((await call("GET", "/api/memory/apps/nobody")).status).toBe(404);
    expect((await call("GET", "/api/memory/apps/notes/missing.md")).status).toBe(404);
    expect((await call("PUT", "/api/memory/shared/a.md", { nope: 1 })).status).toBe(400);
    expect((await call("PUT", "/api/memory/shared/a.md", { text: "x".repeat(70_000) })).status).toBe(413);
  } finally {
    server.stop(true);
    await removeTemp(f.home);
  }
});

test("a save made from an older version is refused, so what an agent wrote meanwhile stays", async () => {
  const f = await fixture();
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createMemoryRoutes({ ws: f.ws, registry: f.registry, builtinShared: [] }) });
  const put = (body: unknown) => fetch(new URL("/api/memory/shared/fact.md", server.url), { method: "PUT", body: JSON.stringify(body) });
  const path = join(f.home, "memory", "fact.md");
  try {
    await Bun.write(path, "one\n");
    const opened = await (await fetch(new URL("/api/memory/shared/fact.md", server.url))).json();
    await Bun.write(path, "one\ntwo (agent)\n");
    const refused = await put({ text: "one\nmine\n", base: opened.hash });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ ok: false, code: "changed" });
    expect((await put({ text: "new", base: null })).status).toBe(409);
    expect(await Bun.file(path).text()).toBe("one\ntwo (agent)\n");
    // From the current version it is written, and answers the hash the next save starts from.
    const now = await (await fetch(new URL("/api/memory/shared/fact.md", server.url))).json();
    const saved = await (await put({ text: "both\n", base: now.hash })).json();
    expect((await put({ text: "again\n", base: saved.hash })).status).toBe(200);
    // Deleted meanwhile, and written again as a new file; no base writes it whatever it holds.
    await rm(path);
    expect(await (await put({ text: "x", base: saved.hash })).json()).toMatchObject({ code: "deleted" });
    expect((await put({ text: "x", base: null })).status).toBe(200);
    expect((await put({ text: "y" })).status).toBe(200);
    expect((await put({ text: "y", base: 3 })).status).toBe(400);
  } finally {
    server.stop(true);
    await removeTemp(f.home);
  }
});

test("a turn mounts its agent's memory: the section in the prompt, the directory writable for the runtime", async () => {
  const f = await fixture();
  const cli = join(f.home, "fake.ts");
  // Prints the arguments of interest back as the answer.
  await Bun.write(cli, `const a=process.argv.slice(2); const sid=crypto.randomUUID();
const p=a[a.indexOf("--append-system-prompt")+1]??"";
const m=p.indexOf("--- Memory ---");
const info={addDir:a.includes("--add-dir")?a[a.indexOf("--add-dir")+1]:null, tools:a.includes("--allowedTools")?a[a.indexOf("--allowedTools")+1]:null, memory:m<0?null:p.slice(m)};
console.log(JSON.stringify({type:"system",subtype:"init",session_id:sid}));
console.log(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"INFO"+JSON.stringify(info)+"END"}]}}));
console.log(JSON.stringify({type:"result",session_id:sid,is_error:false}));`);
  await Bun.write(join(f.home, "memory", "prefers-zh.md"), "---\nname: Zh\ndescription: answer in Chinese\n---\nAnswer in Chinese.\n");
  await Bun.write(join(f.home, "memory", "gpu.md"), "---\nname: GPU box\ndescription: the card\nmachine: box\n---\nAn RTX.\n");
  await Bun.write(join(f.home, "memory", "laptop.md"), "---\nname: Laptop\ndescription: the lid\nmachine: laptop\n---\nCloses.\n");
  const db = new Database(":memory:");
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    routes: createAgentRoutes({ ws: f.ws, machine: "box", registry: f.registry, layout: new LayoutStore(db), sessions: new SessionStore(db), runs: new RunRegistry(db), runtimes: claudeOnly([process.execPath, cli]) }),
  });
  const turn = async (agent: string): Promise<{ addDir: string | null; tools: string | null; memory: string | null }> => {
    const res = await fetch(new URL(`/api/agents/${agent}/chat`, server.url), { method: "POST", body: JSON.stringify({ message: "hi" }) });
    const text = await res.text();
    const m = /INFO(.*?)END/.exec(text.replace(/\\"/g, '"').replace(/\\\\/g, "\\"))?.[1];
    if (!m) throw new Error(`no answer: ${text.slice(0, 400)}`);
    return JSON.parse(m) as { addDir: string | null; tools: string | null; memory: string | null };
  };
  try {
    const shared = join(f.home, "memory");
    const helper = await turn("notes/helper");
    expect(helper.addDir).toBe(shared);
    // The Edit rule is written for a POSIX path only (runtimes/claude-live.ts addDirArgs).
    expect(helper.tools).toBe(process.platform === "win32" ? null : `Edit(/${shared}/**)`);
    expect(helper.memory).toContain(`the directory ${shared}`);
    expect(helper.memory).toContain("- [Zh](prefers-zh.md) — answer in Chinese");
    // The index is generated for this machine: its own facts in, another machine's only counted.
    expect(helper.memory).toContain("- [GPU box](gpu.md) — the card");
    expect(helper.memory).not.toContain("laptop.md");
    expect(helper.memory).toContain("1 more fact is about other machines: laptop");
    expect(helper.memory).toContain(`(this machine is "box")`);
    // Reading an agent's sessions mounts nothing: its memory directory is made by its first turn.
    const memoryDir = join(f.home, "data", "notes", "memory");
    expect((await fetch(new URL("/api/agents/notes/librarian/sessions", server.url))).status).toBe(200);
    expect((await fetch(new URL("/api/agents/notes/librarian/sessions/s-0000001", server.url))).status).toBe(404);
    expect(existsSync(memoryDir)).toBe(false);
    const own = await turn("notes/librarian");
    expect(existsSync(memoryDir)).toBe(true);
    expect(own.addDir).toBe(join(f.home, "data", "notes", "memory"));
    expect(own.memory).toContain("(empty: no memories yet)");
    expect(await turn("notes/quiet")).toEqual({ addDir: null, tools: null, memory: null });
    expect((await turn("space/assistant")).addDir).toBe(shared);
    expect((await turn("space/director")).addDir).toBe(shared);
    expect((await turn("space/engineer")).memory).toBeNull();
  } finally {
    server.stop(true);
    await removeTemp(f.home);
  }
});

test("local/ facts are reached as one encoded segment; the sync routes answer on a Space with and without peers", async () => {
  const f = await fixture();
  const routes = (sync?: MemorySync) => createMemoryRoutes({ ws: f.ws, registry: f.registry, builtinShared: [], machine: "box", ...(sync ? { sync } : {}) });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: routes() });
  const call = (method: string, path: string, body?: unknown, s = server) => fetch(new URL(path, s.url), { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
  try {
    expect((await call("PUT", "/api/memory/shared/local%2Fports.md", { text: "---\nname: Ports\ndescription: which\n---\nx\n" })).status).toBe(200);
    expect(await Bun.file(join(f.home, "memory", "local", "ports.md")).exists()).toBe(true);
    const view = await (await call("GET", "/api/memory/shared")).json();
    expect(view.machine).toBe("box");
    expect(view.files.map((x: { name: string }) => x.name)).toEqual(["MEMORY.md", "local/ports.md"]);
    expect((await (await call("GET", "/api/memory/shared/local%2Fports.md")).json()).text).toContain("Ports");
    expect((await call("PUT", "/api/memory/shared/local%2F..%2Fx.md", { text: "x" })).status).toBe(400);
    // No peers: no hub, nothing to approve.
    expect(await (await call("GET", "/api/memory/sync")).json()).toMatchObject({ ok: true, hub: false, machine: "box", held: [] });
    expect((await call("POST", "/api/memory/sync/approve", { file: "a.md" })).status).toBe(409);
    expect((await call("POST", "/api/memory/sync/approve", {})).status).toBe(400);

    // A hub: a peer's fact is held back, then approved over the route and pulled in.
    const peerDir = join(f.home, "peer-memory");
    await Bun.write(join(peerDir, "repo.md"), "---\nname: Repo\ndescription: where\n---\n/home/someone/code\n");
    const peer = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createMemoryPeerRoutes({ dir: peerDir, machine: "other" }) });
    const sync = new MemorySync({ dir: join(f.home, "memory"), statePath: join(f.home, "data", "memory-sync.json"), machine: "box", git: false, log: () => {}, peers: () => [{ name: "other", request: (path, init) => fetch(new URL(path, peer.url), init) }] });
    const hub = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: routes(sync) });
    try {
      const ran = await (await call("POST", "/api/memory/sync", undefined, hub)).json();
      expect(ran).toMatchObject({ ok: true, hub: true, peers: [{ name: "other", state: "ok" }], held: [{ file: "repo.md", from: "other" }] });
      expect(await (await call("GET", "/api/memory/sync", undefined, hub)).json()).toMatchObject({ held: [{ file: "repo.md" }] });
      expect((await call("POST", "/api/memory/sync/approve", { file: "nope.md" }, hub)).status).toBe(404);
      expect(await (await call("POST", "/api/memory/sync/approve", { file: "repo.md" }, hub)).json()).toEqual({ ok: true, file: "repo.md", approved: 1 });
      await call("POST", "/api/memory/sync", undefined, hub);
      expect(await Bun.file(join(f.home, "memory", "repo.md")).text()).toContain("/home/someone/code");
      // local/ stays on its machine.
      expect(await Bun.file(join(peerDir, "local", "ports.md")).exists()).toBe(false);
    } finally {
      hub.stop(true);
      peer.stop(true);
    }
  } finally {
    server.stop(true);
    await removeTemp(f.home);
  }
});
