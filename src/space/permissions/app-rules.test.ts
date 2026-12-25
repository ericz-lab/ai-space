import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PackageStore } from "../packages/store.ts";
import { removeTemp } from "../testing.ts";
import { workspacePaths } from "../workspace.ts";
import { appRules } from "./app-rules.ts";

/** What the person is asked when a turn makes, builds or installs an app (docs/permissions.md#switches). */

let home = "";
beforeEach(async () => (home = await mkdtemp(join(tmpdir(), "space-app-rules-"))));
afterEach(() => removeTemp(home));

function setup() {
  const rules = appRules({ ws: workspacePaths(home), store: new PackageStore(new Database(":memory:")), titleOf: (app, lang) => (app === "gems" ? (lang === "zh" ? "宝石匣" : "Gems") : undefined) });
  return async (path: string, body: unknown, params: Record<string, string> = {}) => {
    const req = Object.assign(new Request("http://x/", { method: "POST", body: body instanceof Uint8Array ? Buffer.from(body) : JSON.stringify(body) }), { params });
    const r = await rules[path]!.POST!.ask(req);
    expect(req.bodyUsed).toBe(false); // the route reads it after the person's yes
    return r instanceof Response ? { status: r.status, error: String(((await r.json()) as { error: string }).error) } : r;
  };
}

test("the question names the app as the person knows it", async () => {
  const ask = setup();
  expect(await ask("/api/studio/apps", { name: "notes", title: "Notes", description: "Keep short notes." })).toEqual({ title: "Make and install a new app: Notes", detail: "Keep short notes.", zh: { title: "做一个新应用并装上：Notes", detail: "Keep short notes." }, makes: "notes" });
  expect(await ask("/api/studio/apps", { name: "notes" })).toEqual({ title: "Make and install a new app: notes", zh: { title: "做一个新应用并装上：notes" }, makes: "notes" });
  expect(await ask("/api/app-catalog/:app/upgrade", {}, { app: "gems" })).toEqual({ title: "Upgrade Gems", detail: "From the app catalog", zh: { title: "升级宝石匣", detail: "来自应用目录" } });
  expect(await ask("/api/app-catalog/:app/install", { from: "source" }, { app: "inspo" })).toMatchObject({ title: "Install inspo", detail: "From the app catalog, built from its source" });
  // What else it does to what the person has is said too.
  expect(await ask("/api/app-catalog/:app/upgrade", { from: "source", ref: "main", replaceApp: true, replaceSource: true }, { app: "gems" })).toMatchObject({ title: "Upgrade Gems", detail: "From the app catalog, built from its source at main; takes the place of another app of that name; sets your changed source aside" });
});

test("going to another Space asks by the machine's address", async () => {
  expect(await setup()("/api/permissions/elsewhere", { url: "http://david:8700" })).toEqual({ title: "Change apps on david:8700", zh: { title: "改 david:8700 上的应用" } });
  expect(await setup()("/api/permissions/elsewhere", { url: "david" })).toMatchObject({ status: 400 });
});

test("a build is asked for by the app's name in the person's language, not by a long path", async () => {
  await Bun.write(join(home, "app-src", "notes", "space.yaml"), "spec: 2\nname: notes\nversion: 1.0.0\nrequires: { spaceApi: 1 }\noffline: { features: [], online: [] }\nlaunch: { kind: static, root: web }\ntitle: Notes\ni18n:\n  zh: { title: 便笺 }\n");
  expect(await setup()("/api/studio/apps/:app/build", {}, { app: "notes" })).toEqual({ title: "Install Notes", detail: "Built from app-src/notes", zh: { title: "安装便笺", detail: "源码在 app-src/notes" }, made: "notes" });
});

test("nobody is asked for what cannot work", async () => {
  const ask = setup();
  await Bun.write(join(home, "app-src", "notes", "space.yaml"), "spec: 2\nname: notes\n");
  expect(await ask("/api/studio/apps", { name: "No Good" })).toMatchObject({ status: 400 });
  expect(await ask("/api/studio/apps", { name: "notes" })).toMatchObject({ status: 409 });
  expect(await ask("/api/studio/apps/:app/build", {}, { app: "gone" })).toMatchObject({ status: 404 });
  expect(await ask("/api/studio/apps/:app/build", {}, { app: "notes" })).toMatchObject({ status: 400, error: expect.stringContaining("space.yaml") });
  expect(await ask("/api/packages", new TextEncoder().encode("not a package"))).toMatchObject({ status: 400 });
});

test("a turn never makes this Space trust a publisher", async () => {
  expect(await setup()("/api/app-catalog/:app/install", { trust: true }, { app: "inspo" })).toMatchObject({ status: 403, error: expect.stringContaining("only the person") });
});
