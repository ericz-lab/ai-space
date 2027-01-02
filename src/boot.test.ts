import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packApplication } from "./space/packages/pack.ts";
import { testCertificate } from "./space/remote/testing.ts";
import { removeTemp, WINDOWS } from "./space/testing.ts";

// The whole boot, as the service unit runs it: `bun src/index.ts` on an empty workspace, then a
// few requests that show the route table is wired with its guards, then SIGTERM and a clean exit.
// boot() wires every module in one function and is otherwise only reached by hand.

setDefaultTimeout(60_000);

type Booted = { base: string; home: string; proc: Bun.Subprocess<"ignore", "pipe", "pipe">; output: () => string };

const started: Booted[] = [];

async function boot(extra: Record<string, string> = {}, prepare?: (home: string) => Promise<void>): Promise<Booted> {
  const home = await mkdtemp(join(tmpdir(), "space-boot-"));
  await prepare?.(home);
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    SPACE_HOME: join(home, "ws"),
    SPACE_HOST: "127.0.0.1",
    SPACE_PORT: "0",
    SPACE_NAME: "boot-test",
    SPACE_DEFAULT_APPS: "none",
    SPACE_ROUTER: "none",
    SPACE_DRAIN_SECONDS: "1",
    ...extra,
  };
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts")], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let out = "";
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    const reader = stream.getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) out += dec.decode(r.value, { stream: true });
  };
  void read(proc.stdout);
  void read(proc.stderr);
  const b: Booted = { base: "", home, proc, output: () => out };
  started.push(b);
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const m = out.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
    if (m) {
      b.base = m[1]!;
      return b;
    }
    if (proc.exitCode !== null) break;
    await Bun.sleep(50);
  }
  throw new Error(`boot did not listen; output:\n${out}`);
}

async function stop(b: Booted): Promise<number> {
  b.proc.kill("SIGTERM");
  return await b.proc.exited;
}

afterEach(async () => {
  for (const b of started.splice(0)) {
    if (b.proc.exitCode === null) b.proc.kill("SIGKILL");
    await b.proc.exited;
    await removeTemp(b.home);
  }
});

describe("boot, external sign-in (the default)", () => {
  test("serves the API with its guards and exits 0 on SIGTERM after the drain", async () => {
    const b = await boot();
    const get = (path: string, headers: Record<string, string> = {}) => fetch(`${b.base}${path}`, { headers });

    const health = await get("/healthz");
    // The version, and the commit and deploy id when a git-push deploy marked the checkout (deploy/post-receive).
    expect([health.status, await health.json()]).toEqual([200, expect.objectContaining({ ok: true, version: expect.stringMatching(/^\d+\.\d+\.\d+/) })]);
    expect(await (await get("/api/auth/session")).json()).toEqual({ ok: true, mode: "external" });
    // No SPACE_API_TOKEN: a loopback caller is the operator.
    expect((await get("/api/services")).status).toBe(200);
    // The usage page asks the peers there are at each read: none now, and one that connects later is asked.
    expect(await (await get("/api/model/usage")).json()).toMatchObject({ ok: true, space: "boot-test", peers: [] });
    // An unknown path is the JSON 404, not Bun's default page.
    const missing = await get("/api/no-such-route");
    expect([missing.status, await missing.json()]).toEqual([404, { ok: false, error: "not found" }]);
    // The page and its script go out packed (web/bundle.ts, space/compress.ts); an answer of a few bytes does not.
    const packed = async (path: string) => (await fetch(`${b.base}${path}`, { headers: { "accept-encoding": "gzip" }, decompress: false })).headers.get("content-encoding");
    const script = /\/chunk-[\w-]+\.js/.exec(await (await get("/")).text())?.[0] ?? "";
    expect([await packed("/"), await packed(script), await packed("/api/interface"), await packed("/api/auth/session")]).toEqual(["gzip", "gzip", null, null]);
    // guardBrowserWrites is on the table: a tokenless write from another site is refused.
    const cross = await fetch(`${b.base}/api/auth/logout`, { method: "POST", headers: { origin: "http://elsewhere.test" } });
    expect(cross.status).toBe(403);

    // Windows has no SIGTERM to handle: the kill ends the process at once, with no drain and no exit code of its own.
    const code = await stop(b);
    if (!WINDOWS) {
      expect(code).toBe(0);
      expect(b.output()).toContain("[space] shutting down");
      expect(b.output()).toMatch(/\[space\] drained in \d+ms/);
    }
  });
});

test("what a person let an app do outlives its new version and goes with its removal", async () => {
  const b = await boot();
  const send = (path: string, method: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${b.base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const install = async (version: string, headers: Record<string, string> = {}) => {
    const dir = join(b.home, "source"), output = join(b.home, `${version}.spaceapp`);
    await Bun.write(join(dir, "space.yaml"), `spec: 2\nname: demo\nversion: ${version}\nrequires: {spaceApi: 1}\noffline: {features: [Read], online: []}\nlaunch: {kind: static, root: web}\n`);
    await Bun.write(join(dir, "web/index.html"), version);
    await packApplication({ dir, output, include: ["web"], sourceIncluded: false, target: { os: "any", arch: "any" } });
    return (await fetch(`${b.base}/api/packages`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-space-allow-unsigned": "true", ...headers }, body: Bun.file(output) })).status;
  };
  const rights = async () => {
    const get = async (path: string) => (await fetch(`${b.base}${path}`)).json();
    const { resolved } = (await get("/api/permissions/resolve?agent=demo/assistant")) as { resolved: { level: string } };
    const mic = (await get("/api/permissions/microphone")) as { apps: unknown[] }, talks = (await get("/api/permissions/talks")) as { apps: { grants: { value: string }[] }[] };
    return [resolved.level, mic.apps.length, talks.apps[0]?.grants[0]?.value];
  };
  expect(await install("1.0.0")).toBe(200);
  expect((await send("/api/permissions", "PUT", { scope: { kind: "app", ref: "demo" }, policy: { level: "full" } })).status).toBe(200);
  expect((await send("/api/permissions/microphone", "PUT", { app: "demo", value: "allow" })).status).toBe(200);
  expect((await send("/api/permissions/talks", "PUT", { app: "demo", value: "allow" })).status).toBe(200);
  expect(await install("2.0.0", { "x-space-upgrade": "true" })).toBe(200);
  expect(await rights()).toEqual(["full", 1, "allow"]);
  expect((await fetch(`${b.base}/api/packages/apps/demo`, { method: "DELETE" })).status).toBe(200);
  expect(await install("3.0.0")).toBe(200);
  expect(await rights()).toEqual(["ask", 0, undefined]);
});

// openssl makes the certificate, and Windows cannot replace a process (src/space/extra-ca.ts).
test.skipIf(WINDOWS)("NODE_EXTRA_CA_CERTS in the workspace .env is trusted by the Server's own calls and handed to what it starts", async () => {
  const { key, cert } = await testCertificate(["localhost"]);
  let asked = 0;
  const catalog = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { key, cert }, fetch: () => (asked++, Response.json({ format: 1, apps: [] })) });
  try {
    const b = await boot({ SPACE_APP_CATALOG: `https://localhost:${catalog.port}/index.json` }, async (home) => {
      await mkdir(join(home, "ws"));
      await writeFile(join(home, "ca.pem"), cert);
      await writeFile(join(home, "ws", ".env"), `NODE_EXTRA_CA_CERTS=${join(home, "ca.pem")}\n`);
    });
    await fetch(`${b.base}/api/app-catalog`);
    expect(asked).toBeGreaterThan(0);
    expect(b.output().match(/starting again with NODE_EXTRA_CA_CERTS/g)).toHaveLength(1);

    const headers = { "content-type": "application/json" };
    const made = (await (await fetch(`${b.base}/api/tasks`, { method: "POST", headers, body: JSON.stringify({ app: "probe", name: "env", schedule: { kind: "every", everyMs: 3_600_000 }, target: { kind: "command", command: "echo ca=$NODE_EXTRA_CA_CERTS", cwd: b.home } }) })).json()) as { task: { id: string } };
    let output = "";
    for (let i = 0; i < 100 && !output; i++) {
      await Bun.sleep(50);
      output = ((await (await fetch(`${b.base}/api/tasks/${made.task.id}/runs`)).json()) as { runs: { output?: string }[] }).runs[0]?.output ?? "";
    }
    expect(output).toContain(`ca=${join(b.home, "ca.pem")}`);
    // The process that was started is the one that serves, and it stops as ever.
    expect(await stop(b)).toBe(0);
  } finally {
    catalog.stop(true);
  }
});

describe("boot, built-in sign-in", () => {
  test("writes an operator token, gates owner routes, and keeps public ones open", async () => {
    const b = await boot({ SPACE_AUTH: "builtin" });
    const tokenFile = join(b.home, "ws", "run", "operator-token");
    // Windows has no permission bits: the file is private through its directory's access list.
    if (!WINDOWS) expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    const token = (await Bun.file(tokenFile).text()).trim();
    expect(token.length).toBeGreaterThanOrEqual(40);

    expect((await fetch(`${b.base}/healthz`)).status).toBe(200);
    expect(await (await fetch(`${b.base}/api/auth/session`)).json()).toMatchObject({ mode: "builtin", initialized: false, signedIn: false });
    const anon = await fetch(`${b.base}/api/services`);
    expect([anon.status, await anon.json()]).toEqual([401, { ok: false, error: "sign-in required", auth: "uninitialized" }]);
    expect((await fetch(`${b.base}/api/services`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${b.base}/api/services`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect(b.output()).toContain("no owner yet");

    // As above: only a POSIX process gets to exit 0 on SIGTERM.
    const code = await stop(b);
    if (!WINDOWS) expect(code).toBe(0);
  });
});

test("a made widget is the person's: a hub reads it in the snapshot and can neither make, change nor tick one", async () => {
  const hub = "hub-token-of-the-test";
  const b = await boot({ SPACE_HUB_TOKEN: hub });
  const call = (method: string, path: string, body?: unknown, token?: string) =>
    fetch(`${b.base}${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const payload = { blocks: [{ type: "status", label: "Milk", value: "today", action: { id: "milk", kind: "check", label: "Bought" } }] };
  const made = await call("POST", "/api/made-widgets", { title: "Shopping", payload });
  expect(made.status).toBe(201);
  const { widget } = (await made.json()) as { widget: { id: string } };
  const one = `/api/made-widgets/${widget.id}`, tick = `/api/widgets/space/made-${widget.id}/action`;

  const snapshot = await call("GET", "/api/peer/snapshot", undefined, hub);
  expect(snapshot.status).toBe(200);
  expect(await snapshot.text()).toContain(`space/made-${widget.id}`);
  for (const token of [hub, "no-such-token"]) {
    const answers = [await call("POST", "/api/made-widgets", { title: "x", payload }, token), await call("PATCH", one, { title: "x" }, token), await call("DELETE", one, undefined, token), await call("POST", tick, { action: "milk" }, token)];
    expect(answers.map((r) => r.status)).toEqual([403, 403, 403, 403]);
  }
  expect((await call("POST", tick, { action: "milk" })).status).toBe(200);
  expect(await (await call("GET", one)).json()).toMatchObject({ widget: { title: "Shopping", payload: { blocks: [{ action: { id: "milk", done: true } }] } } });
});

describe("a new Space, with the Director and the Engineer out of the sidebar", () => {
  /** The live stand-in as the Space's Claude Code; each process leaves its agent and its run token in `turns`. */
  const standIn = async (home: string) => {
    await mkdir(join(home, "ws"), { recursive: true });
    const cli = join(home, "claude.ts");
    await writeFile(cli, `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (process.env.SPACE_RUN_TOKEN) appendFileSync(${JSON.stringify(join(home, "turns"))}, process.env.SPACE_AGENT_ID + " " + process.env.SPACE_RUN_TOKEN + "\\n");
const p = Bun.spawn([process.execPath, ${JSON.stringify(join(import.meta.dir, "space", "runtimes", "testing-live.ts"))}, "claude", ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.on("SIGTERM", () => p.kill());
process.exit(await p.exited);
`);
    await writeFile(join(home, "ws", "runtimes.yaml"), `default: claude\nruntimes:\n  claude:\n    kind: claude-code\n    bin: ${JSON.stringify([process.execPath, cli])}\n`);
  };

  test("orders, scheduled and spoken ones, and work handed to the Engineer run as before, and the sidebar stays", async () => {
    const b = await boot({ FAKE_LIVE_SESSION: "unique" }, standIn);
    const call = async <T>(method: string, path: string, body?: unknown, token?: string) => {
      const r = await fetch(`${b.base}${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: r.status, body: (await r.json()) as T };
    };
    const rail = async () => (await call<{ rail: string[] }>("GET", "/api/dashboards")).body.rail;
    const first = ["builtin:store"];
    expect(await rail()).toEqual(first);

    type Topic = { id: number; title: string; state: string; lead: { agent: string } };
    const topics = async () => (await call<{ topics: Topic[] }>("GET", "/api/orders")).body.topics;
    const settled = async (n: number) => {
      for (const end = Date.now() + 30_000; Date.now() < end; await Bun.sleep(100)) {
        const all = await topics();
        if (all.length >= n && all.every((t) => t.state !== "working")) return all;
      }
      throw new Error(`the orders did not end: ${JSON.stringify(await topics())}\n${b.output()}`);
    };

    // One typed to the Engineer, one a schedule gives, one spoken (the capture target, sorted, to the Director).
    expect((await call("POST", "/api/orders", { text: "typed", to: "engineer", id: crypto.randomUUID() })).status).toBe(201);
    const made = await call<{ schedule: { id: number } }>("POST", "/api/orders/schedules", { title: "Daily", text: "scheduled", schedule: { kind: "every", everyMs: 3_600_000 } });
    expect(made.status).toBe(201);
    expect((await call("POST", `/api/orders/schedules/${made.body.schedule.id}/run`)).status).toBe(200);
    expect((await settled(2)).map((t) => [t.lead.agent, t.state]).sort()).toEqual([["space/director", "done"], ["space/engineer", "done"]]);
    expect((await call("POST", "/api/capture/text?to=space/order", { text: "wait", via: "voice", id: crypto.randomUUID() })).status).toBe(200);

    // The Director's running turn hands work to the Engineer, with the token its process was given.
    const tokens = async () => (await Bun.file(join(b.home, "turns")).text()).trim().split("\n").map((l) => l.split(" ") as [string, string]);
    let started: { status: number; body: { delegation?: { id: number; to: { agent: string } } } } | undefined;
    for (const end = Date.now() + 30_000; started?.status !== 201 && Date.now() < end; await Bun.sleep(100))
      for (const [agent, token] of await tokens()) if (agent === "space/director" && started?.status !== 201) started = await call("POST", "/api/delegations", { to: "engineer", brief: "mend it" }, token);
    expect([started?.status, started?.body.delegation?.to.agent]).toEqual([201, "space/engineer"]);
    const delegation = async () => (await call<{ delegation: { state: string } }>("GET", `/api/delegations/${started!.body.delegation!.id}`)).body.delegation.state;
    for (const end = Date.now() + 30_000; (await delegation()) === "running" && Date.now() < end; ) await Bun.sleep(100);
    expect(await delegation()).toBe("done");

    // Using them pins nothing: the sidebar is the person's.
    expect(await rail()).toEqual(first);
  });

  test("the first turn of a scheduled order updates the widget its text names, and a turn of another order does not", async () => {
    const hub = "hub-token-of-the-test";
    const b = await boot({ FAKE_LIVE_SESSION: "unique", SPACE_HUB_TOKEN: hub }, standIn);
    const call = async <T>(method: string, path: string, body: unknown, token?: string) => {
      const r = await fetch(`${b.base}${path}`, { method, headers: { "content-type": "application/json", "x-space-caller": "hub/space", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as T };
    };
    const payload = (value: number) => ({ blocks: [{ type: "metric", label: "Pages", value }] });
    const made = await call<{ widget: { id: string } }>("POST", "/api/made-widgets", { title: "Reading", payload: payload(1) });
    const widget = `/api/made-widgets/${made.body.widget.id}`;
    /** The token of the one turn that runs `start`'s order; the stand-in's `wait` keeps it running. */
    const tokenOf = async (start: () => Promise<unknown>) => {
      const turns = async () => ((await Bun.file(join(b.home, "turns")).exists()) ? (await Bun.file(join(b.home, "turns")).text()).trim().split("\n") : []);
      const before = (await turns()).length;
      await start();
      for (const end = Date.now() + 30_000; Date.now() < end; await Bun.sleep(50)) {
        const line = (await turns())[before];
        if (line) return line.split(" ")[1]!;
      }
      throw new Error(`no turn started\n${b.output()}`);
    };
    const schedule = async (text: string) => {
      const r = await call<{ schedule: { id: number } }>("POST", "/api/orders/schedules", { title: "Daily", text, schedule: { kind: "every", everyMs: 3_600_000 } });
      return () => call("POST", `/api/orders/schedules/${r.body.schedule.id}/run`, {});
    };
    const other = await tokenOf(await schedule("wait"));
    expect((await call("PATCH", widget, { payload: payload(2) }, other)).status).toBe(403);
    // An order from a hub's person is not one the person here wrote, whatever it says of itself.
    const theirs = { text: `Keep made-${made.body.widget.id} current.\nwait`, id: crypto.randomUUID() };
    const from = (via: string) => call("POST", "/api/peer/call/space/order", { ...theirs, via }, hub);
    expect((await from("schedule")).status).toBe(400);
    const sent = await tokenOf(() => from("type"));
    expect((await call("PATCH", widget, { payload: payload(2) }, sent)).status).toBe(403);
    const named = await tokenOf(await schedule(`Keep made-${made.body.widget.id} current.\nwait`));
    expect((await call("PATCH", widget, { payload: payload(3) }, named)).status).toBe(200);
    expect((await call("DELETE", widget, {}, named)).status).toBe(403);
  });
});
