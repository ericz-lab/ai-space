import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import { AppRegistry } from "../panel/registry.ts";
import { LayoutStore } from "../panel/layout.ts";
import { claudeOnly } from "../runtimes/registry.ts";
import { loadManifest } from "../scheduler/manifest.ts";
import { workspacePaths } from "../workspace.ts";
import { createAgentRoutes } from "./api.ts";
import { createMemoryRoutes } from "./memory-api.ts";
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
    expect((await call("PUT", "/api/memory/shared/MEMORY.md", { text: "- [Zh](prefers-zh.md) — answer in Chinese\n" })).status).toBe(200);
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
  await Bun.write(join(f.home, "memory", "MEMORY.md"), "- [Zh](prefers-zh.md) — answer in Chinese\n");
  const db = new Database(":memory:");
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    routes: createAgentRoutes({ ws: f.ws, registry: f.registry, layout: new LayoutStore(db), sessions: new SessionStore(db), runs: new RunRegistry(db), runtimes: claudeOnly([process.execPath, cli]) }),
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
    const own = await turn("notes/librarian");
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
