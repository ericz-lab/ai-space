/**
 * `bun desktop/electron/dev/update-drive.ts [--app=<packaged .app>] [--only=<case>,…]`: the Mac client's own
 * update for real (docs/electron-desktop.md#updates): one packaged client (`bun desktop/electron/build.ts &&
 * bun desktop/electron/package.ts --dir --mac`) made into an old and a new version, each as a throwaway app with
 * an id of its own and no `aispace:` links, a server that plays the releases, and dev/fake-space.ts as its Space.
 * Nothing here touches an installed client: every case has its own folder, user data and ports, the windows
 * stay hidden, and only the programs under that folder are ever stopped, by their pids.
 *
 * Cases: press (the rail's pill, back on the same page), quit (left alone), rolled-back (a new version that
 * ends at its start, after a press), parts (only what is new is fetched), undone (the same after a quit), dead (one that does not start at all),
 * sum, truncated, offline, folder (no right to write), and for a client signed with a certificate same-signer,
 * other-signer, next-signer (one the client was told of), ad-hoc and unsigned. Those are signed with two certificates made here, in a keychain of the
 * drive's own; AI_SPACE_UPDATE_SIGN="<sha-1>,<sha-1>" takes two of this Mac's instead (of different teams).
 */
import { chmod, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { array, decodeValue, fieldsOrNull, object, string } from "../../../src/space/decode.ts";
import { RELEASE_SIGNERS } from "../../../src/space/release-names.ts";
import { startFakeSpace } from "./fake-space.ts";

const HERE = resolve(import.meta.dir, "..");
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const PACKAGED = resolve(arg("app") ?? join(HERE, "release", "mac-arm64", "AI Space.app"));
const ID = "dev.ai-space.update-drive";
const ARCH = process.arch;
const $ = async (cmd: string[]) => {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} ended with ${code}: ${err.trim().slice(0, 300)}`);
  return out;
};
const until = async <T>(what: string, ask: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(150)) {
    const r = await ask().catch(() => null);
    if (r) return r;
  }
  throw new Error(`waited in vain: ${what}`);
};

const root = await realpath(await mkdtemp(join(tmpdir(), "ai-space-update-")));
/** Two self-signed certificates in a keychain that is only named to `codesign`, never added to the person's list. */
const KEYCHAIN = join(root, "drive.keychain-db");
async function certificates(): Promise<string[]> {
  const given = (process.env.AI_SPACE_UPDATE_SIGN ?? "").split(",").filter(Boolean);
  if (given.length === 2) return given;
  await $(["security", "create-keychain", "-p", "drive", KEYCHAIN]);
  await $(["security", "unlock-keychain", "-p", "drive", KEYCHAIN]);
  const made: string[] = [];
  for (const name of ["one", "other"]) {
    const [key, cert, both] = ["key", "pem", "p12"].map((e) => join(root, `${name}.${e}`)) as [string, string, string];
    await $(["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert, "-subj", `/CN=Update drive ${name}`, "-addext", "keyUsage=critical,digitalSignature", "-addext", "extendedKeyUsage=critical,codeSigning"]);
    await $(["/usr/bin/openssl", "pkcs12", "-export", "-inkey", key, "-in", cert, "-out", both, "-passout", "pass:drive"]);
    await $(["security", "import", both, "-k", KEYCHAIN, "-P", "drive", "-T", "/usr/bin/codesign"]);
    made.push((await $(["/usr/bin/openssl", "x509", "-in", cert, "-noout", "-fingerprint", "-sha1"])).split("=")[1]!.trim().replaceAll(":", ""));
  }
  await $(["security", "set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", "drive", KEYCHAIN]);
  return made;
}
const [ONE, OTHER] = (await certificates()) as [string, string];
const plist = (app: string) => join(app, "Contents", "Info.plist");
const versionOf = async (app: string) => (await $(["plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist(app)])).trim();
const OLD = await versionOf(PACKAGED);
/** The next version, written in as many characters, so the client's archive keeps its shape. */
const NEW = OLD.replace(/\d$/, (n) => String((Number(n) + 1) % 10));
if (Bun.semver.order(NEW, OLD) <= 0) throw new Error(`no higher version as long as ${OLD}`);

/** `next`: the certificate it knows as the releases' signer, in the place of RELEASE_SIGNERS'. */
type Make = { version?: string; how?: "good" | "ends" | "dead"; sign?: string; next?: string; map?: boolean };
/** The packaged client as another version of the throwaway app, at `<dir>/AI Space Update.app`. */
async function make(dir: string, o: Make = {}): Promise<string> {
  const app = join(dir, "AI Space Update.app");
  await mkdir(dir, { recursive: true });
  await $(["cp", "-Rc", PACKAGED, app]);
  // The Server inside is not this drive's, and weighs most of it.
  await rm(join(app, "Contents", "Resources", "space"), { recursive: true, force: true });
  const version = o.version ?? OLD;
  await $(["plutil", "-replace", "CFBundleIdentifier", "-string", ID, plist(app)]);
  for (const k of ["CFBundleShortVersionString", "CFBundleVersion"]) await $(["plutil", "-replace", k, "-string", version, plist(app)]);
  await $(["plutil", "-remove", "CFBundleURLTypes", plist(app)]);
  const asar = join(app, "Contents", "Resources", "app.asar");
  const bytes = Buffer.from(await Bun.file(asar).arrayBuffer());
  const put = (from: string, to: string) => {
    const at = bytes.indexOf(from);
    if (at < 0 || to.length > from.length) throw new Error(`the client has no ${from}`);
    bytes.write(to.padEnd(from.length), at, "latin1");
  };
  put(`var VERSION = "${OLD}"`, `var VERSION = "${version}"`);
  if (o.how === "ends") put(".whenReady().then(start)", ".quit()");
  if (o.how === "dead") put("[update] came up", "[update] came no");
  if (o.next) put(/[0-9a-f]{40}/.exec(RELEASE_SIGNERS[0]!)![0], o.next.toLowerCase());
  await Bun.write(asar, bytes);
  await $(["codesign", "--force", "--deep", "--sign", o.sign ?? "-", ...(o.sign && !process.env.AI_SPACE_UPDATE_SIGN ? ["--keychain", KEYCHAIN] : []), app]);
  return app;
}

/** What electron-builder writes beside an archive, by its own code, on Electron's Node as package.ts runs it. */
async function blockmap(zip: string): Promise<void> {
  const electron = String(require(join(HERE, "node_modules", "electron", "index.js")));
  const code = `require(${JSON.stringify(join(HERE, "node_modules", "app-builder-lib", "out", "targets", "blockmap", "blockmap.js"))}).buildBlockMap(process.argv[1], "gzip", process.argv[1] + ".blockmap")`;
  await $(["env", "ELECTRON_RUN_AS_NODE=1", electron, "-e", code, zip]);
}

const releases = new Map<string, { zip: string; sha256: string; size: number }>();
/** One archive per kind of new version, made once. */
async function release(key: string, o: Make): Promise<void> {
  const dir = join(root, "releases", key);
  const app = await make(dir, { version: NEW, ...o });
  const zip = join(root, "releases", `${key}.zip`);
  await $(["ditto", "-c", "-k", "--keepParent", "--zlibCompressionLevel", "1", app, zip]);
  await rm(dir, { recursive: true, force: true });
  const file = Bun.file(zip);
  if (o.map) await blockmap(zip);
  releases.set(key, { zip, sha256: new Bun.CryptoHasher("sha256").update(await file.arrayBuffer()).digest("hex"), size: file.size });
}

/** `/<kind>/<release>/…` is laid out as the mirror is; `kind` spoils it. */
const hits: { path: string; headers: string[]; range?: string }[] = [];
const host = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    hits.push({ path, headers: [...req.headers.keys()].concat(req.headers.get("user-agent") ?? ""), ...(req.headers.has("range") ? { range: req.headers.get("range")! } : {}) });
    const [, kind = "", key = "", folder = ""] = path.split("/");
    const r = releases.get(key);
    if (!r) return new Response("no", { status: 404 });
    if (folder === "latest") {
      const name = `ai-space-desktop-${NEW}-macos-${ARCH}${kind === "unsigned" ? "-unsigned" : ""}.zip`;
      const map = Bun.file(`${r.zip}.blockmap`);
      const artifacts = [
        { name, size: r.size, sha256: kind === "sum" ? "0".repeat(64) : r.sha256, stable: `ai-space-desktop-macos-${ARCH}.zip` },
        { name: name.replace(".zip", ".dmg"), size: 1, sha256: "0".repeat(64), stable: `ai-space-desktop-macos-${ARCH}.dmg` },
        ...((await map.exists()) ? [{ name: `${name}.blockmap`, size: map.size, sha256: new Bun.CryptoHasher("sha256").update(await map.bytes()).digest("hex"), stable: `ai-space-desktop-macos-${ARCH}.zip.blockmap` }] : []),
      ];
      return Response.json({ product: "ai-space", version: NEW, commit: "drive", artifacts });
    }
    if (path.endsWith(".blockmap")) return new Response(Bun.file(`${r.zip}.blockmap`));
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "") ?? [];
    if (a && b) return new Response(Bun.file(r.zip).slice(Number(a), Number(b) + 1), { status: 206, headers: { "content-range": `bytes ${a}-${b}/${r.size}` } });
    return new Response(kind === "truncated" ? Bun.file(r.zip).slice(0, Math.floor(r.size / 2)) : Bun.file(r.zip));
  },
});
const fake = startFakeSpace({ shell: true });
const SPACE = "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10";

const debugPages = array(object({ url: string, webSocketDebuggerUrl: string }));
/** The value of an expression in one of the client's pages, over the debugger it was started with. */
async function evaluate<T>(port: number, page: (url: string) => boolean, expression: string): Promise<T> {
  const pages = decodeValue(await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(), debugPages, "the debugger's pages");
  const p = pages.find((x) => page(x.url));
  if (!p) throw new Error("no such page");
  const ws = new WebSocket(p.webSocketDebuggerUrl);
  try {
    return await new Promise<T>((done, fail) => {
      const timer = setTimeout(() => fail(new Error("no answer")), 5000);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
      ws.onerror = () => fail(new Error("no debugger"));
      ws.onmessage = (m) => {
        clearTimeout(timer);
        const answer = fieldsOrNull(JSON.parse(String(m.data)));
        const said = fieldsOrNull(answer?.result);
        if (!said || said.exceptionDetails) fail(new Error(`the page threw: ${JSON.stringify(said?.exceptionDetails ?? answer)?.slice(0, 300)}`));
        else done(fieldsOrNull(said.result)?.value as T);
      };
    });
  } finally {
    ws.close();
  }
}

type View = { version: string; update: { state: { kind: string; version?: string; why?: string; url?: string } } };
class Client {
  readonly apps: string;
  readonly app: string;
  private readonly data: string;
  private readonly port: number;
  constructor(readonly dir: string, private readonly from: string) {
    this.apps = join(dir, "apps");
    this.app = join(this.apps, "AI Space Update.app");
    this.data = join(dir, "data");
    const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    this.port = free.port!;
    void free.stop(true);
  }
  async setUp(o: Make = {}): Promise<this> {
    await make(this.apps, o);
    await Bun.write(join(this.data, "config", "connections.json"), JSON.stringify([{ id: SPACE, name: "Studio", url: fake.url, isDefault: true }]));
    // None of the person's keys, no menu bar item, no notice.
    await Bun.write(join(this.data, "config", "desktop-settings.json"), JSON.stringify({ version: 1, menuBar: false, features: { "quick-chat": { shortcut: "off" }, "quick-order": { shortcut: "off" }, livedesk: { shortcut: "off" }, notifications: { enabled: false }, voice: { enabled: false } } }));
    return this;
  }
  start = () => $(["open", "-n", "-g", "-j", this.app, "--args", `--user-data=${this.data}`, `--update-from=${this.from}`, "--update-every=1500", "--local-ports=1", `--remote-debugging-port=${this.port}`, "--hidden", "--lang=en"]);
  async pids(): Promise<number[]> {
    const out = await $(["ps", "-axo", "pid=,comm="]);
    return out.split("\n").flatMap((l) => (l.replace(/^\s*\d+\s+/, "") === join(this.app, "Contents", "MacOS", "AI Space") ? [Number.parseInt(l, 10)] : []));
  }
  view = () => evaluate<View>(this.port, (u) => u.startsWith("aispace-ui://shell"), `space.invoke("state.get").then((s) => ({ version: s.version, update: s.features.update }))`);
  page = <T>(expression: string) => evaluate<T>(this.port, (u) => u.startsWith(fake.url), expression);
  is = (kind: string) => until(`${basename(this.dir)}: ${kind}`, async () => {
    const v = await this.view();
    if (process.env.VERBOSE) console.error(basename(this.dir), JSON.stringify(v));
    return v.update.state.kind === kind && v;
  });
  runs = (version: string) => until(`${basename(this.dir)}: ${version} runs`, async () => (await this.view()).version === version);
  async quit(): Promise<void> {
    for (const p of await this.pids()) process.kill(p);
    await until("the client quit", async () => (await this.pids()).length === 0);
  }
  pill = () => this.page<string>(`document.querySelector(".sh-update-pill")?.textContent ?? ""`);
  /** The stand-in Space has a turn under way, so the first press is answered by the question, once. */
  async press(): Promise<void> {
    const press = `document.querySelector(".sh-update-pill").click()`;
    await this.page(press);
    await until("the question", async () => (await this.pill()) === "Work is running. Restart?", 6000);
    await this.page(press);
  }
  left = async () => (await readdir(this.apps)).filter((n) => n !== basename(this.app));
  log = () => $(["sh", "-c", `cat "$0"/logs/*.log 2>/dev/null | grep update || true`, this.data]);
}

const same = (what: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const cases: Record<string, { release: string; new?: Make; old?: Make; spoil?: string; run: (c: Client) => Promise<void> }> = {
  press: {
    release: "good",
    run: async (c) => {
      await c.start();
      await c.is("ready");
      same("the app before the press", await versionOf(c.app), OLD);
      await until("the pill", () => c.page<boolean>(`document.querySelector(".sh-update-pill")?.textContent === "Restart to update"`));
      await c.page(`location.hash = "#/all"`);
      const [was] = await c.pids();
      await c.press();
      await c.runs(NEW);
      same("the installed app", await versionOf(c.app), NEW);
      if ((await c.pids()).includes(was!)) throw new Error("the old process still runs");
      await until("the page it was on", () => c.page<boolean>(`location.hash === "#/all"`));
      await until("nothing is left beside it", async () => (await c.left()).length === 0);
      same("the pill", await c.page(`!!document.querySelector(".sh-update-pill")`), false);
      await c.is("current");
    },
  },
  quit: {
    release: "good",
    run: async (c) => {
      await c.start();
      await c.is("ready");
      await c.quit();
      await until("the new version in place", async () => (await versionOf(c.app)) === NEW);
      await Bun.sleep(1500);
      same("programs after the quit", await c.pids(), []);
      await c.start();
      await c.runs(NEW);
      await until("nothing is left beside it", async () => (await c.left()).length === 0);
    },
  },
  "rolled-back": {
    release: "ends",
    new: { how: "ends" },
    run: async (c) => {
      await c.start();
      await c.is("ready");
      await until("the pill", () => c.page<boolean>(`!!document.querySelector(".sh-update-pill")`));
      await c.press();
      await until("the old one went", async () => (await c.pids()).length === 0);
      const v = await c.is("failed");
      same("what runs, and why", [v.version, v.update.state.version, v.update.state.why, await versionOf(c.app)], [OLD, NEW, "start", OLD]);
    },
  },
  parts: {
    release: "mapped",
    new: { map: true },
    run: async (c) => {
      // As the update to the version that runs would have left it.
      await release("before", { version: OLD, map: true });
      const was = releases.get("before")!.zip;
      await mkdir(join(c.dir, "data", "cache", "update"), { recursive: true });
      await $(["cp", "-c", was, join(c.dir, "data", "cache", "update", "base")]);
      await $(["cp", `${was}.blockmap`, join(c.dir, "data", "cache", "update", "base.blockmap")]);
      await c.start();
      await c.is("ready");
      const mine = hits.filter((h) => h.path.includes("/mapped/") && h.path.endsWith(".zip"));
      const bytes = mine.reduce((n, h) => n + (h.range ? h.range.slice(6).split("-").reduce((a, b) => Number(b) - a + 1, 0) : Infinity), 0);
      const { size } = releases.get("mapped")!;
      console.log(`[update]      parts: ${(bytes / 1e6).toFixed(1)} of ${(size / 1e6).toFixed(1)} MB in ${mine.length} requests`);
      if (!(bytes < size / 4)) throw new Error("most of it was fetched");
      await c.quit();
      await until("the new version in place", async () => (await versionOf(c.app)) === NEW);
      await $(["codesign", "--verify", "--deep", "--strict", c.app]);
    },
  },
  undone: {
    release: "ends",
    new: { how: "ends" },
    run: async (c) => {
      await c.start();
      await c.is("ready");
      await c.quit();
      await until("the new version in place", async () => (await versionOf(c.app)) === NEW);
      for (let i = 0; i < 2; i++) {
        await c.start();
        await until("it was started", async () => (await c.pids()).length > 0);
        await until("it ended", async () => (await c.pids()).length === 0);
      }
      await c.start();
      await c.runs(OLD);
      const v = await c.is("failed");
      same("why, and the app", [v.update.state.why, await versionOf(c.app)], ["start", OLD]);
    },
  },
  dead: { release: "dead", new: { how: "dead" }, run: (c) => turnedDown(c, "problem", "start") },
  sum: { release: "good", spoil: "sum", run: (c) => turnedDown(c, "problem", "sum") },
  truncated: { release: "good", spoil: "truncated", run: (c) => turnedDown(c, "problem", "size") },
  offline: { release: "good", spoil: "offline", run: (c) => turnedDown(c, "problem", "offline") },
  folder: {
    release: "good",
    run: async (c) => {
      await chmod(c.apps, 0o555);
      try {
        await turnedDown(c, "manual", "folder");
      } finally {
        await chmod(c.apps, 0o755);
      }
    },
  },
  "same-signer": {
    release: "one",
    new: { sign: ONE },
    old: { sign: ONE },
    run: async (c) => {
      await c.start();
      await c.is("ready");
      await until("the pill", () => c.page<boolean>(`!!document.querySelector(".sh-update-pill")`));
      await c.press();
      await c.runs(NEW);
    },
  },
  "other-signer": { release: "other", new: { sign: OTHER }, old: { sign: ONE }, run: (c) => turnedDown(c, "manual", "signer") },
  "next-signer": {
    release: "other",
    new: { sign: OTHER },
    old: { sign: ONE, next: OTHER },
    run: async (c) => {
      await c.start();
      await c.is("ready");
      await c.quit();
      await until("the new version in place", async () => (await versionOf(c.app)) === NEW);
    },
  },
  "ad-hoc": { release: "good", old: { sign: ONE }, run: (c) => turnedDown(c, "manual", "signer") },
  unsigned: { release: "good", spoil: "unsigned", old: { sign: ONE }, run: (c) => turnedDown(c, "manual", "unsigned") },
};
/** It says why, stays the version it was, and leaves nothing beside the app; a quit changes nothing. */
async function turnedDown(c: Client, kind: string, why: string): Promise<void> {
  await c.start();
  const v = await c.is(kind);
  same("why", v.update.state.why, why);
  same("the pill", await c.page(`!!document.querySelector(".sh-update-pill")`), false);
  same("beside the app", await c.left(), []);
  await c.quit();
  await Bun.sleep(500);
  same("the app", await versionOf(c.app), OLD);
}

const only = arg("only")?.split(",");
const chosen = Object.entries(cases).filter(([name]) => !only || only.includes(name));
let failed = 0;
const t0 = Date.now();
const clients: Client[] = [];
async function some<T>(items: T[], at: number, run: (x: T) => Promise<void>): Promise<void> {
  const rest = [...items];
  await Promise.all(Array.from({ length: at }, async () => {
    for (let x = rest.shift(); x; x = rest.shift()) await run(x);
  }));
}
try {
  const kinds = new Map(chosen.map(([, c]) => [c.release, c.new ?? {}]));
  await some([...kinds], 3, ([key, o]) => release(key, o));
  console.log(`[update] ${OLD} → ${NEW}, ${kinds.size} releases made (${Math.round((Date.now() - t0) / 1000)} s)`);
  await some(chosen, 4, async ([name, k]) => {
    const from = k.spoil === "offline" ? "http://127.0.0.1:1/releases" : `http://127.0.0.1:${host.port}/${k.spoil ?? "good"}/${k.release}`;
    const c = new Client(join(root, name), from);
    clients.push(c);
    const began = Date.now();
    try {
      await c.setUp(k.old);
      await k.run(c);
      console.log(`[update] ok   ${name} (${Math.round((Date.now() - began) / 1000)} s)`);
    } catch (e) {
      failed++;
      console.log(`[update] FAIL ${name}: ${(e as Error).message}\n${await c.log()}`);
    } finally {
      await c.quit().catch(() => {});
      // The script that swapped the two sees that it is done within a second; its folder stays until then.
      await until("the swap's script ended", async () => !(await $(["ps", "-axo", "command="])).includes(`${c.dir}/data/config/update/swap.sh`), 5000).catch(() => {});
      if (!process.argv.includes("--keep")) await rm(c.dir, { recursive: true, force: true }).catch(() => {});
    }
  });
  const told = new Set(hits.flatMap((h) => h.headers));
  console.log(`[update] what the release host was sent: ${[...told].sort().join(", ")}`);
} finally {
  for (const c of clients) await c.quit().catch(() => {});
  void host.stop(true);
  fake.stop();
  await $(["security", "delete-keychain", KEYCHAIN]).catch(() => {});
  if (!process.argv.includes("--keep")) await rm(root, { recursive: true, force: true });
}
console.log(failed ? `[update] ${failed} of ${chosen.length} failed` : `[update] all ${chosen.length} hold (${Math.round((Date.now() - t0) / 1000)} s)`);
process.exit(failed ? 1 : 0);
