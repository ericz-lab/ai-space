/**
 * The client's update without Electron: the download against a local server that plays the releases, the
 * whole of it with an AppImage that is a small shell script (its installer needs nothing of Linux), the
 * hand-over by the real native/posix/swap.sh, and what each system's part says of itself. The Mac app is
 * tried for real by dev/update-drive.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { onStart, sourceAt } from "../../core/update.ts";
import type { UpdateState } from "../../shared/update.ts";
import { AppImageInstaller, outerEnv } from "./appimage.ts";
import { Base } from "./base.ts";
import { downloadFile, dropParts, type Fetch, latestRelease, partName } from "./download.ts";
import { PROBED } from "./installer.ts";
import { Records } from "./record.ts";
import { Updater } from "./updater.ts";
import { installerArgs, WindowsInstaller } from "./windows.ts";

const SCRIPT = join(import.meta.dir, "..", "..", "..", "native", "posix", "swap.sh");
const posix = describe.skipIf(process.platform === "win32");
const sum = (s: string) => createHash("sha256").update(s).digest("hex");
/** The connection breaks at the end of an answer marked `x-cut` (`ranged`). */
const get: Fetch = async (url, init) => {
  const res = await fetch(url, init);
  if (!res.headers.has("x-cut")) return res;
  let left: Uint8Array | null = new Uint8Array(await res.arrayBuffer());
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (left) c.enqueue(left);
      else c.error(new Error("the connection was lost"));
      left = null;
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: res.status, headers: res.headers });
};
const until = async (ok: () => boolean | Promise<boolean>, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await ok()) return true;
  return false;
};

let dir: string;
let server: ReturnType<typeof Bun.serve>;
let base: string;
/** What the release host serves by path; a function answers itself. */
let served: Record<string, string | (() => Response)>;
/** `body` as a host with ranges serves it; `cut`: the connection breaks after so many bytes of an answer. */
const ranged = (body: string, o: { cut?: number } = {}) => () => {
  const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(asked.at(-1)!.headers.range ?? "") ?? [];
  const what = a === undefined ? body : body.slice(Number(a), Number(b) + 1);
  const init = a === undefined ? {} : { status: 206, headers: { "content-range": `bytes ${a}-${b}/${body.length}` } };
  return o.cut === undefined ? new Response(what, init) : new Response(what.slice(0, o.cut), { ...init, headers: { ...init.headers, "x-cut": "1" } });
};
let asked: { path: string; headers: Record<string, string> }[];
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      asked.push({ path, headers: Object.fromEntries(req.headers) });
      const s = served[path];
      return typeof s === "function" ? s() : s === undefined ? new Response("no", { status: 404 }) : new Response(s);
    },
  });
  base = `http://127.0.0.1:${server.port}/releases`;
});
afterAll(() => server.stop(true));
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "client-update-"));
  served = {};
  asked = [];
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const publish = (version: string, body: string, o: { sha256?: string; size?: number } = {}) => {
  const name = `ai-space-desktop-${version}-linux-x64.AppImage`;
  served[`/releases/v${version}/${name}`] = body;
  served["/releases/latest/manifest.json"] = JSON.stringify({ product: "ai-space", version, commit: "c", created: "", artifacts: [{ name, size: o.size ?? Buffer.byteLength(body), sha256: o.sha256 ?? sum(body), stable: "ai-space-desktop-linux-x64.AppImage" }] });
};

describe("a download", () => {
  const body = "the new version ".repeat(20_000);
  const file = { name: "f", stable: "f", size: body.length, sha256: sum(body) };
  const load = (f = file) => downloadFile(get, `${base}/f`, f, join(dir, "deep", "f"), () => {}, 1000).then(() => "ok", (e: { why?: string }) => e.why);
  test("is kept when its size and SHA-256 are the release's, and says how far it is", async () => {
    served["/releases/f"] = body;
    const said: number[] = [];
    await downloadFile(get, `${base}/f`, file, join(dir, "f"), (n) => said.push(n));
    expect(await readFile(join(dir, "f"), "utf8")).toBe(body);
    expect(said.at(-1)).toBe(100);
  });
  test("is thrown away when it is another file, too short, too long or missing", async () => {
    served["/releases/f"] = body.replace("new", "bad");
    expect(await load()).toBe("sum");
    served["/releases/f"] = body.slice(0, 1000);
    expect(await load()).toBe("size");
    served["/releases/f"] = `${body}more`;
    expect(await load()).toBe("size");
    delete served["/releases/f"];
    expect(await load()).toBe("answer");
    expect(existsSync(join(dir, "deep", "f"))).toBe(false);
  });
  const at = () => join(dir, "deep", "f");
  const ranges = () => asked.map((a) => a.headers.range ?? "whole");
  test("that stops, or breaks, is gone on with where it was, as often as it takes", async () => {
    served["/releases/f"] = () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(body.slice(0, 1000))) }));
    expect(await load()).toBe("offline");
    expect((await stat(at())).size).toBe(1000);
    served["/releases/f"] = ranged(body, { cut: 5000 });
    expect(await load()).toBe("offline");
    served["/releases/f"] = () => new Response("busy", { status: 503 });
    expect(await load()).toBe("offline");
    expect((await stat(at())).size).toBe(6000);
    served["/releases/f"] = ranged(body);
    expect(await load()).toBe("ok");
    const end = body.length - 1;
    expect(ranges()).toEqual(["whole", `bytes=1000-${end}`, `bytes=6000-${end}`, `bytes=6000-${end}`]);
    expect(await readFile(at(), "utf8")).toBe(body);
    // Whole already, when the client ended before it was looked at: nothing is fetched.
    expect(await load()).toBe("ok");
    expect(asked.length).toBe(4);
  });
  test("a part that is not this file's, or a host without ranges: fetched whole at once", async () => {
    await mkdir(dirname(at()), { recursive: true });
    for (const [part, serves] of [["x".repeat(4000), ranged(body)], [body.slice(0, 4000), body], [`${body}more`, ranged(body)]] as const) {
      await writeFile(at(), part);
      served["/releases/f"] = serves;
      expect(await load()).toBe("ok");
      expect(ranges().at(-1)).toBe("whole");
      expect(await readFile(at(), "utf8")).toBe(body);
    }
    await writeFile(at(), body.slice(0, 4000));
    served["/releases/f"] = body.replace("new", "bad");
    expect(await load()).toBe("sum");
    expect(existsSync(at())).toBe(false);
  });
  test("one put together from the file before goes on after what stands of it", async () => {
    await writeFile(join(dir, "old"), `${"-".repeat(10)}${body.slice(2000, 9000)}`);
    const have = { file: join(dir, "old"), pieces: [{ at: 0, size: 2000 }, { at: 2000, size: 7000, from: 10 }, { at: 9000, size: body.length - 9000 }] };
    await mkdir(dirname(at()), { recursive: true });
    for (const [kept, fetched] of [[500, ["bytes=500-1999", `bytes=9000-${body.length - 1}`]], [3000, [`bytes=9000-${body.length - 1}`]], [9500, [`bytes=9500-${body.length - 1}`]]] as const) {
      await writeFile(at(), body.slice(0, kept));
      served["/releases/f"] = ranged(body);
      asked = [];
      await downloadFile(get, `${base}/f`, file, at(), () => {}, 1000, have);
      expect(ranges()).toEqual([...fetched]);
      expect(await readFile(at(), "utf8")).toBe(body);
    }
  });
  test("parts go when they are another file's, or old", async () => {
    const other = { ...file, sha256: sum("other") };
    const names = [partName(file), partName(other), "1.2.0"];
    for (const n of names) await writeFile(join(dir, n), "x");
    expect(await dropParts(dir, { old: true })).toBe(2);
    const long = new Date(Date.now() - 8 * 86_400_000);
    await utimes(join(dir, partName(other)), long, long);
    expect(await dropParts(dir, { old: true })).toBe(1);
    await writeFile(join(dir, partName(other)), "x");
    expect(await dropParts(dir, { keep: partName(file) })).toBe(1);
    expect(await dropParts(dir)).toBe(0);
    expect((await readdir(dir)).filter((n) => names.includes(n))).toEqual(["1.2.0"]);
  });
  test("the manifest comes from the second source when the first has none", async () => {
    publish("1.2.0", body);
    const dead = sourceAt("http://127.0.0.1:1/r")!;
    const found = await latestRelease(get, [dead, sourceAt(`${base}/none`)!, sourceAt(base)!]);
    expect(found.release.version).toBe("1.2.0");
    expect(found.source.latest).toBe(`${base}/latest/manifest.json`);
    await expect(latestRelease(get, [dead])).rejects.toMatchObject({ why: "offline" });
    served["/releases/latest/manifest.json"] = "<html>";
    await expect(latestRelease(get, [sourceAt(base)!])).rejects.toMatchObject({ why: "answer" });
  });
});

/**
 * An AppImage that is a script: it answers the probe, and otherwise says its version in `ran` and that it
 * came up, unless it is a `broken` one, or one that cannot start at all.
 */
const client = (version: string, how: "good" | "broken" | "dead" = "good") => `#!/bin/sh
${how === "dead" ? "exit 3" : ""}
if [ "$1" = --update-probe ]; then echo "${PROBED} ${version}"; exit 0; fi
echo "${version} $*" >> "$RAN"
${how === "good" ? 'touch "$UP"' : ""}
exec sleep 30
`;

posix("an update, whole", () => {
  let app: string;
  let ran: string;
  let records: Records;
  let states: UpdateState["kind"][];
  let started: number[];
  const env = () => ({ ...process.env, RAN: ran, UP: records.up });
  const lines = async () => (await readFile(ran, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
  const installerOf = (version: string) => new AppImageInstaller({ packaged: true, version, file: app, program: "/mnt/ai-space", script: SCRIPT, env: env() });
  const make = (version: string, o: { auto?: boolean; leaves?: boolean } = {}) => {
    const installer = installerOf(version);
    // The Mac's unpacks the archive it is given and leaves it, where this one moves the file.
    if (o.leaves) {
      const move = installer.prepare.bind(installer);
      installer.prepare = async (file, v) => (await copyFile(file, `${file}.own`), move(`${file}.own`, v));
    }
    const u: Updater = new Updater({ version, platform: "linux", arch: "x64", installer, records, base: new Base(join(dir, "cache", "update")), sources: [sourceAt(base)!], fetch: get, auto: () => o.auto !== false, onChange: () => states.push(u.state.kind), log: () => {} });
    return u;
  };
  /** What a client does first (begin.ts). */
  const begin = (version: string) => {
    const r = onStart(records.get(), version, records.outcome());
    records.put(r.next);
    return r;
  };
  /** A client that is quitting: a process that ends in a moment. */
  const quitting = () => Bun.spawn(["sleep", "0.3"]).pid;
  beforeEach(async () => {
    app = join(dir, "apps", "AI Space.AppImage");
    ran = join(dir, "ran");
    records = new Records(join(dir, "config", "update"));
    states = [];
    started = [];
    await mkdir(join(dir, "apps"));
    await writeFile(app, client("1.1.0"));
    await chmod(app, 0o755);
  });
  afterEach(async () => {
    // The stand-in clients the script started, by the pids of this test's own folder.
    const ps = await new Response(Bun.spawn(["ps", "-axo", "pid=,ppid=,command="]).stdout).text();
    for (const l of ps.split("\n")) if (l.includes(dir)) started.push(Number.parseInt(l, 10));
    for (const p of started) try { process.kill(p); } catch {}
  });

  test("is fetched unasked, made ready beside the client, and changes nothing until it quits", async () => {
    publish("1.2.0", client("1.2.0"));
    const u = make("1.1.0");
    await u.check();
    expect(u.state).toEqual({ kind: "ready", version: "1.2.0" });
    expect([...new Set(states)]).toEqual(["checking", "downloading", "preparing", "ready"]);
    expect(await readFile(app, "utf8")).toBe(client("1.1.0"));
    expect(await readdir(join(dir, "apps"))).toEqual([".AI Space.AppImage.update", "AI Space.AppImage"]);
    // Not again while it waits, and a restart of the old client finds it there.
    const before = asked.length;
    await u.check();
    expect(asked.length).toBe(before + 1);
    const later = make("1.1.0");
    await later.resume();
    expect(later.ready).toBe("1.2.0");
  });

  test("pressed: the client is replaced once it is gone, started with its flags, and the one before goes when it is up", async () => {
    publish("1.2.0", client("1.2.0"));
    const u = make("1.1.0");
    await u.check();
    expect(u.handOver({ pid: quitting(), args: ["--user-data=/t"], restart: true, hidden: false, back: { space: "s", hash: "/talk/9" } })).toBe(true);
    expect(await until(async () => (await lines()).length > 0)).toBe(true);
    expect(await lines()).toEqual(["1.2.0 --user-data=/t"]);
    expect(await readFile(app, "utf8")).toBe(client("1.2.0"));
    const next = make("1.2.0");
    expect(begin("1.2.0").back).toEqual({ space: "s", hash: "/talk/9" });
    await next.cameUp();
    await next.resume();
    expect(records.get()).toEqual({});
    expect(await readdir(join(dir, "apps"))).toEqual(["AI Space.AppImage"]);
  });

  test("left alone: it is put in place when the client quits, and nothing is started", async () => {
    publish("1.2.0", client("1.2.0"));
    const u = make("1.1.0");
    await u.check();
    u.handOver({ pid: quitting(), args: [], restart: false, hidden: false });
    expect(await until(() => records.outcome() === "swapped")).toBe(true);
    expect(await readFile(app, "utf8")).toBe(client("1.2.0"));
    expect(await lines()).toEqual([]);
  });

  test("a version that never comes up after such a quit is undone at its third start", async () => {
    publish("1.2.0", client("1.2.0", "broken"));
    const u = make("1.1.0");
    await u.check();
    u.handOver({ pid: quitting(), args: [], restart: false, hidden: false });
    await until(() => records.outcome() === "swapped");
    for (let i = 0; i < 2; i++) expect(begin("1.2.0").undo).toBeUndefined();
    installerOf("1.2.0").undo(begin("1.2.0").undo!, records, { pid: quitting(), args: ["--lang=zh"], restart: true, hidden: false });
    expect(await until(async () => (await lines()).length > 0)).toBe(true);
    expect(await lines()).toEqual(["1.1.0 --lang=zh"]);
    begin("1.1.0");
    const old = make("1.1.0");
    await old.check();
    expect(old.state).toEqual({ kind: "failed", version: "1.2.0", why: "start" });
  });

  test("a version that does not come up after a press is taken back by the script", async () => {
    const [installed, next, previous] = [app, join(dir, "next"), join(dir, "previous")];
    await writeFile(next, client("1.2.0", "broken"), { mode: 0o755 });
    const script = records.begin(SCRIPT);
    const p = Bun.spawn(["/bin/sh", script, String(quitting()), installed, next, previous, records.up, records.said, "2", "exec", "--lang=zh"], { env: env() });
    expect(await p.exited).toBe(0);
    expect(records.outcome()).toBe("rolled-back");
    expect(await until(async () => (await lines()).length === 2)).toBe(true);
    expect(await lines()).toEqual(["1.2.0 --lang=zh", "1.1.0 --lang=zh"]);
    expect(await readFile(app, "utf8")).toBe(client("1.1.0"));
  }, 20_000);

  test("a move that fails leaves the client as it was, and starts it again", async () => {
    const script = records.begin(SCRIPT);
    const p = Bun.spawn(["/bin/sh", script, String(quitting()), app, join(dir, "missing"), join(dir, "previous"), records.up, records.said, "2", "exec"], { env: env(), stderr: "ignore" });
    expect(await p.exited).toBe(1);
    expect(records.outcome()).toBe("kept");
    expect(await readFile(app, "utf8")).toBe(client("1.1.0"));
    expect(await until(async () => (await lines()).length === 1)).toBe(true);
  });

  test("one that cannot start here is not offered, and not fetched again by itself", async () => {
    publish("1.2.0", client("1.2.0", "dead"));
    const u = make("1.1.0");
    await u.check();
    expect(u.state).toMatchObject({ kind: "problem", why: "start" });
    const count = asked.length;
    await u.check();
    expect(asked.slice(count).map((a) => a.path)).toEqual(["/releases/latest/manifest.json"]);
    expect(u.state).toMatchObject({ kind: "problem", why: "start" });
    expect(await readdir(join(dir, "apps"))).toEqual(["AI Space.AppImage"]);
    expect(u.handOver({ pid: 1, args: [], restart: true, hidden: false })).toBe(false);
  });

  test("a download that is not the release's leaves nothing; the next one may be good", async () => {
    const good = client("1.2.0");
    publish("1.2.0", good, { size: good.length + 5 });
    const u = make("1.1.0");
    await u.check();
    expect(u.state).toMatchObject({ kind: "problem", why: "size" });
    expect(await readdir(join(dir, "apps"))).toEqual(["AI Space.AppImage"]);
    publish("1.2.0", good);
    await u.check();
    expect(u.ready).toBe("1.2.0");
  });

  test("a broken connection: the next look goes on with it, after a restart of the client too; a newer version does not", async () => {
    const heavy = (v: string) => `${client(v)}${`# of ${v}\n`.repeat(5000)}`;
    const path = (v: string) => `/releases/v${v}/ai-space-desktop-${v}-linux-x64.AppImage`;
    const parts = async () => (await readdir(join(dir, "apps", ".AI Space.AppImage.update")).catch(() => [])).filter((n) => n.startsWith("part-"));
    publish("1.2.0", heavy("1.2.0"));
    served[path("1.2.0")] = ranged(heavy("1.2.0"), { cut: 7000 });
    const u = make("1.1.0");
    await u.check();
    expect(u.state).toMatchObject({ kind: "problem", why: "offline" });
    expect(await parts()).toEqual([`part-${sum(heavy("1.2.0"))}`]);

    publish("1.3.0", heavy("1.3.0"));
    served[path("1.3.0")] = ranged(heavy("1.3.0"), { cut: 9000 });
    const next = make("1.1.0");
    await next.resume();
    expect((await parts()).length).toBe(1);
    await next.check();
    expect(asked.at(-1)).toMatchObject({ path: path("1.3.0") });
    expect(asked.at(-1)!.headers.range).toBeUndefined();
    expect(await parts()).toEqual([`part-${sum(heavy("1.3.0"))}`]);

    served[path("1.3.0")] = ranged(heavy("1.3.0"));
    await next.check();
    expect(asked.at(-1)!.headers.range).toBe(`bytes=9000-${heavy("1.3.0").length - 1}`);
    expect(next.ready).toBe("1.3.0");
    expect(await readFile(join(dir, "apps", ".AI Space.AppImage.update", "1.3.0", "AI Space.AppImage"), "utf8")).toBe(heavy("1.3.0"));
    expect(await parts()).toEqual([]);
  });

  test("a part goes with its folder once nothing newer is offered", async () => {
    publish("1.2.0", client("1.2.0"));
    served["/releases/v1.2.0/ai-space-desktop-1.2.0-linux-x64.AppImage"] = ranged(client("1.2.0"), { cut: 20 });
    const u = make("1.1.0");
    await u.check();
    expect(await readdir(join(dir, "apps"))).toEqual([".AI Space.AppImage.update", "AI Space.AppImage"]);
    publish("1.1.0", client("1.1.0"));
    await u.check();
    expect(u.state).toEqual({ kind: "current" });
    expect(await readdir(join(dir, "apps"))).toEqual(["AI Space.AppImage"]);
  });

  test("with automatic downloads off it only says so, until it is asked for", async () => {
    publish("1.2.0", client("1.2.0"));
    const u = make("1.1.0", { auto: false });
    await u.check();
    expect(u.state).toEqual({ kind: "available", version: "1.2.0" });
    await u.check({ again: true, download: true });
    expect(u.ready).toBe("1.2.0");
  });

  describe("with the archive before kept", () => {
    const K = 1024;
    /** A client heavy with what does not change from one version to the next. */
    const heavy = (version: string) => `${client(version)}\n${["a", "b", "c", "d"].map((c) => `# ${c.repeat(100 * K)}`).join("\n")}\n# built ${version}\n`;
    /** Cut at the line ends, which electron-builder's cutter finds by the content too. */
    const mapOf = (body: string) => {
      const parts = body.split(/(?<=\n)/);
      return gzipSync(JSON.stringify({ version: "2", files: [{ name: "file", offset: 0, checksums: parts.map(sum), sizes: parts.map((p) => p.length) }] }));
    };
    const release = (version: string, how: "parts" | "no parts" | "another map" = "parts") => {
      publish(version, heavy(version));
      const m = JSON.parse(served["/releases/latest/manifest.json"] as string);
      const [f] = m.artifacts;
      const map = mapOf(how === "another map" ? "something else" : heavy(version));
      served[`/releases/v${version}/${f.name}.blockmap`] = () => new Response(map);
      m.artifacts.push({ name: `${f.name}.blockmap`, size: map.length, sha256: createHash("sha256").update(map).digest("hex"), stable: `${f.stable}.blockmap` });
      served["/releases/latest/manifest.json"] = JSON.stringify(m);
      served[`/releases/v${version}/${f.name}`] = () => {
        const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(asked.at(-1)!.headers.range ?? "") ?? [];
        if (a === undefined || how === "no parts") return new Response(heavy(version));
        return new Response(heavy(version).slice(Number(a), Number(b) + 1), { status: 206, headers: { "content-range": `bytes ${a}-${b}/${heavy(version).length}` } });
      };
    };
    const ranges = () => asked.filter((r) => r.path.endsWith(".AppImage")).map((r) => r.headers.range ?? "whole");
    const kept = () => join(dir, "cache", "update", "base");
    const updated = async (u: Updater, version: string) => {
      asked = [];
      await u.check({ again: true });
      expect(u.ready).toBe(version);
      expect(await readFile(join(dir, "apps", ".AI Space.AppImage.update", version, "AI Space.AppImage"), "utf8")).toBe(heavy(version));
      expect(await readFile(kept(), "utf8")).toBe(heavy(version));
    };

    test("only what is new is fetched, and the first one whole", async () => {
      const u = make("1.1.0", { leaves: true });
      release("1.2.0");
      await updated(u, "1.2.0");
      expect(ranges()).toEqual(["whole"]);
      release("1.3.0");
      await updated(u, "1.3.0");
      // The script at its start and the last line; the 400 KB between them are the old file's.
      expect(ranges().length).toBe(2);
      expect(ranges().every((r) => r.startsWith("bytes="))).toBe(true);
    });
    test("a host without parts, a spoiled archive or another file's map: fetched whole", async () => {
      const u = make("1.1.0", { leaves: true });
      release("1.2.0");
      await updated(u, "1.2.0");
      release("1.3.0", "no parts");
      await updated(u, "1.3.0");
      expect(ranges().at(-1)).toBe("whole");
      await writeFile(kept(), heavy("1.3.0").replaceAll("a", "z"));
      release("1.4.0");
      await updated(u, "1.4.0");
      expect(ranges().at(-1)).toBe("whole");
      release("1.5.0", "another map");
      asked = [];
      await u.check();
      expect(u.ready).toBe("1.5.0");
      expect(ranges()).toEqual(["whole"]);
    });
  });

  test("a newer release takes the place of the one that waits", async () => {
    publish("1.2.0", client("1.2.0"));
    const u = make("1.1.0");
    await u.check();
    publish("1.3.0", client("1.3.0"));
    await u.check();
    expect(u.ready).toBe("1.3.0");
    expect(await readdir(join(dir, "apps", ".AI Space.AppImage.update"))).toEqual(["1.3.0"]);
  });

  test("a folder it may not write to: the version and its link, nothing fetched", async () => {
    publish("1.2.0", client("1.2.0"));
    await chmod(join(dir, "apps"), 0o555);
    const u = make("1.1.0");
    await u.check();
    await chmod(join(dir, "apps"), 0o755);
    expect(u.state).toEqual({ kind: "manual", version: "1.2.0", why: "folder", url: `${base}/v1.2.0/ai-space-desktop-1.2.0-linux-x64.AppImage` });
    expect(asked.map((a) => a.path)).toEqual(["/releases/latest/manifest.json"]);
  });

  test("no connection is a problem of the moment", async () => {
    const u = make("1.1.0");
    await u.check();
    expect(u.state).toMatchObject({ kind: "problem", why: "answer" });
  });
});

test("the next AppImage starts in the environment outside the running one", () => {
  expect(outerEnv({ APPIMAGE: "/a", APPDIR: "/tmp/.mount_x", OWD: "/h", ARGV0: "a", PATH: "/tmp/.mount_x/usr/bin:/usr/bin", LD_LIBRARY_PATH: "/tmp/.mount_x/usr/lib", HOME: "/h" })).toEqual({ PATH: "/usr/bin", HOME: "/h" });
  expect(outerEnv({ PATH: "/usr/bin" })).toEqual({ PATH: "/usr/bin" });
});

describe("Windows", () => {
  const make = (out: string, code = 0) => new WindowsInstaller({ packaged: true, version: "1.1.0", program: join(dir, "AI Space", "AI Space.exe"), cache: join(dir, "cache"), run: async () => ({ code, out }) });
  test("only a copy the installer put there replaces itself", async () => {
    await mkdir(join(dir, "AI Space"));
    expect((await make("").copy()).installed).toBe(false);
    await writeFile(join(dir, "AI Space", "Uninstall AI Space.exe"), "");
    expect(await make("").copy()).toMatchObject({ installed: true, writable: true, path: join(dir, "AI Space") });
  });
  test("an installer waits in the cache once its publisher is known to be the client's", async () => {
    const at = join(dir, "cache", "update", "download");
    await mkdir(dirname(at), { recursive: true });
    await writeFile(at, "exe");
    const staged = await make("NotSigned|\r\nNotSigned|").prepare(at, "1.2.0");
    expect((await stat(staged.path)).size).toBe(3);
    expect(await make("NotSigned|\r\nNotSigned|").found("1.2.0")).toEqual(staged);
    expect(await make("Valid|CN=A\r\nNotSigned|").found("1.2.0")).toBeNull();
    await writeFile(at, "exe");
    await expect(make("Valid|CN=A\r\nValid|CN=B").prepare(at, "1.2.0")).rejects.toMatchObject({ why: "signer" });
    expect(existsSync(join(dir, "cache", "update", "1.2.0"))).toBe(false);
  });
  test("it runs silently, and starts the client again only when asked", () => {
    expect(installerArgs(true)).toEqual(["--updated", "/S", "--force-run"]);
    expect(installerArgs(false)).toEqual(["--updated", "/S"]);
  });
});
