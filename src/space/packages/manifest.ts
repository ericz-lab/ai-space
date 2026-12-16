import { manifestFromDocument, type Manifest } from "../manifest/manifest.ts";
import { parseStorageSpec } from "../storage/spec.ts";
import { parseBackupSpec } from "../storage/backup/spec.ts";
import { parseNotifySpec } from "../notify/spec.ts";
import { choice, integer, mapping, text } from "../decode.ts";
import { packagePath, PACKAGE_API, releaseVersion } from "./contract.ts";

export type AppLaunch =
  | { kind: "static"; root: string; index: string }
  | { kind: "process"; runtime: "bun" | "native"; entry: string; args: string[]; mode: "on-demand" | "background"; idleTimeoutMs: number; health: string };

/** Package manifests enter the registry only through receipt-verified installation loading. */
export type PackageManifest = Omit<Manifest, "spec" | "service" | "url" | "deploy"> & {
  spec: 2;
  version: string;
  requires: { spaceApi: number; bun?: string };
  offline: { features: string[]; online: string[] };
  launch?: AppLaunch;
  /** How a source checkout becomes this package on a developer's machine; never run at install. */
  build?: SourceBuild;
  /** What the app opens to its copies on connected Spaces (docs/cross-machine.md#apps-that-find-themselves). */
  counterparts?: Counterparts;
};

/**
 * `counterparts:`: the app's copies on connected Spaces may call it, under one `protocol` (a positive integer the
 * app raises when its copies can no longer talk to each other) and on `paths` only: each an absolute path, matched
 * exactly, or ending in `/*` for that path and everything under it.
 */
export type Counterparts = { protocol: number; paths: string[] };

/**
 * `build:`: the commands `space app build` and `space app release` run in a scratch copy of the
 * source before packing it (docs/app-catalog.md#building-from-source). Installing a package never
 * runs them. `include` is what the package carries; `source` is added when a release includes its
 * source (default: every top-level entry of the checkout).
 */
export type SourceBuild = { install: string[]; run: string[]; include: string[]; source?: string[] };

const COMMON = ["name", "title", "description", "icon", "status", "repo", "i18n", "agents", "widgets", "skills", "tasks", "storage", "notify", "backup", "events", "provides", "model", "speech", "assistant", "checks"];

export function parsePackageManifest(yaml: string): PackageManifest {
  const doc = mapping(Bun.YAML.parse(yaml), "manifest", ["spec", "version", "requires", "offline", "launch", "build", "counterparts", ...COMMON]);
  if (doc.spec !== 2) throw new Error("package manifest must use spec: 2; legacy checkouts must be explicitly migrated");
  const name = text(doc.name, "name", 64);
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name) || name === "." || name === "..") throw new Error("invalid package app name");
  const version = releaseVersion(doc.version);
  const r = mapping(doc.requires, "requires", ["spaceApi", "bun"]);
  const requires = { spaceApi: integer(r.spaceApi, "requires.spaceApi", 1, Number.MAX_SAFE_INTEGER), ...(r.bun === undefined ? {} : { bun: releaseVersion(r.bun, "requires.bun") }) };
  const o = mapping(doc.offline, "offline", ["features", "online"]);
  const offline = { features: labels(o.features, "offline.features"), online: labels(o.online, "offline.online") };
  if (offline.features.some((f) => offline.online.includes(f))) throw new Error("a feature cannot be both offline and online");
  const launch = doc.launch === undefined ? undefined : parseLaunch(doc.launch);
  const build = doc.build === undefined ? undefined : parseBuild(doc.build);
  const counterparts = doc.counterparts === undefined ? undefined : parseCounterparts(doc.counterparts);
  if (launch?.kind === "process" && launch.runtime === "bun" && !requires.bun) throw new Error("a bun launch requires requires.bun");
  if (launch?.kind !== "process" && doc.checks !== undefined) throw new Error("checks require a process launch");

  // Reuse the existing component validators without accepting v2 in the running registry.
  // The synthetic service only satisfies checks' validation; it never escapes this function.
  // The document goes over as it is: Bun 1.3.0 cannot read back its own YAML for a quoted string with " ... " in it.
  const common = Object.fromEntries(COMMON.filter((key) => Object.hasOwn(doc, key)).map((key) => [key, doc[key]]));
  const legacy = manifestFromDocument(structuredClone({ ...common, spec: 1, ...(launch?.kind === "process" ? { service: { command: "package-validation-only", port: 1 } } : {}) }), `/packages/${name}`);
  parseStorageSpec(doc.storage);
  parseNotifySpec(doc.notify);
  const backup = parseBackupSpec(doc.backup);
  if (backup.schedule && !backup.timezone) throw new Error("backup.schedule requires an explicit timezone");
  const { spec: _spec, service: _service, url: _url, deploy: _deploy, ...rest } = legacy;
  if (legacy.widgets.some((w) => w.kind === "embed")) throw new Error("package embed widgets require isolated frame support; use an items widget or the app page");
  for (const agent of legacy.agents) {
    if (agent.cwd !== ".") packagePath(agent.cwd, "agent.cwd");
    if (agent.prompt) packagePath(agent.prompt.replace(/^\.\//, ""), "agent.prompt");
  }
  for (const task of legacy.tasks) {
    if (task.target.kind === "http") {
      const url = task.target.url;
      if (url.startsWith("/")) {
        if (launch?.kind !== "process" || url.startsWith("//") || /[\\\\#\x00-\x20]/.test(url)) throw new Error(`task ${task.name} needs a local path and process launch`);
      } else if (!/^https:\/\//.test(url)) throw new Error(`task ${task.name} must use a local path or an HTTPS URL`);
    }
    if (task.schedule.kind === "cron" && !task.schedule.tz) throw new Error(`task ${task.name} requires an explicit timezone`);
    if (task.schedule.kind === "at" && !/(Z|[+-]\d{2}:\d{2})$/i.test(task.schedule.at)) throw new Error(`task ${task.name} requires an offset-bearing at timestamp`);
  }
  return { ...rest, spec: 2, version, requires, offline, ...(launch ? { launch } : {}), ...(build ? { build } : {}), ...(counterparts ? { counterparts } : {}) };
}

export function assertPackageCompatibility(manifest: PackageManifest, bunVersion?: string): void {
  if (manifest.requires.spaceApi > PACKAGE_API) throw new Error(`requires package API ${manifest.requires.spaceApi}; this host supports ${PACKAGE_API}`);
  if (manifest.requires.bun) {
    if (!bunVersion) throw new Error("package requires Bun on the host");
    const current = releaseVersion(bunVersion, "host Bun version").split(".").map(Number);
    const minimum = manifest.requires.bun.split(".").map(Number);
    const first = current.findIndex((n, i) => n !== minimum[i]);
    if (first >= 0 && current[first]! < minimum[first]!) throw new Error(`requires Bun >= ${manifest.requires.bun}`);
  }
}

function parseLaunch(raw: unknown): AppLaunch {
  const l = mapping(raw, "launch", ["kind", "root", "index", "runtime", "entry", "args", "mode", "idleTimeoutMs", "health"]);
  const kind = choice(l.kind, "launch.kind", ["static", "process"]);
  if (kind === "static") {
    mapping(raw, "static launch", ["kind", "root", "index"]);
    return { kind, root: packagePath(l.root, "launch.root"), index: packagePath(l.index ?? "index.html", "launch.index") };
  }
  mapping(raw, "process launch", ["kind", "runtime", "entry", "args", "mode", "idleTimeoutMs", "health"]);
  const runtime = choice(l.runtime, "launch.runtime", ["bun", "native"]);
  const entry = packagePath(l.entry, "launch.entry");
  const mode = choice(l.mode ?? "on-demand", "launch.mode", ["on-demand", "background"]);
  const idleTimeoutMs = integer(l.idleTimeoutMs ?? 300_000, "launch.idleTimeoutMs", 1000, 86_400_000);
  if (mode === "background" && l.idleTimeoutMs !== undefined) throw new Error("background launch cannot set idleTimeoutMs");
  const health = text(l.health, "launch.health", 1024);
  if (!/^\/(?!\/)[A-Za-z0-9/_-]*$/.test(health)) throw new Error("launch.health must be a local absolute path without query or fragment");
  if (l.args !== undefined && (!Array.isArray(l.args) || l.args.length > 100)) throw new Error("launch.args must be a list of at most 100 arguments");
  const args = ((l.args ?? []) as unknown[]).map((arg, i) => text(arg, `launch.args[${i}]`, 4096));
  return { kind, runtime, entry, args, mode, idleTimeoutMs, health };
}

function parseCounterparts(raw: unknown): Counterparts {
  const c = mapping(raw, "counterparts", ["protocol", "paths"]);
  const protocol = integer(c.protocol, "counterparts.protocol", 1, 1_000_000);
  if (!Array.isArray(c.paths) || !c.paths.length || c.paths.length > 100) throw new Error("counterparts.paths must list 1 to 100 paths");
  const paths = c.paths.map((p, i) => counterpartPath(p, `counterparts.paths[${i}]`));
  if (new Set(paths).size !== paths.length) throw new Error("counterparts.paths contains duplicates");
  return { protocol, paths };
}

/** An absolute path without query, fragment, dot segments or encoded characters; `*` only as a last `/*`. */
function counterpartPath(raw: unknown, where: string): string {
  const path = text(raw, where, 1024);
  const base = path.endsWith("/*") ? path.slice(0, -1) : path;
  if (!/^\/[A-Za-z0-9/_.~-]*$/.test(base) || base.includes("//") || base.split("/").some((s) => s === "." || s === "..")) throw new Error(`${where} must be an absolute path, exact or ending in /* (no query, fragment, dot segments or encoded characters)`);
  return path;
}

function parseBuild(raw: unknown): SourceBuild {
  const b = mapping(raw, "build", ["install", "run", "include", "source"]);
  const commands = (value: unknown, where: string): string[] => {
    const list = value === undefined ? [] : typeof value === "string" ? [value] : value;
    if (!Array.isArray(list) || list.length > 10) throw new Error(`${where} must be a command or a list of at most 10 commands`);
    return list.map((c, i) => text(c, `${where}[${i}]`, 1000));
  };
  const paths = (value: unknown, where: string): string[] => {
    if (!Array.isArray(value) || !value.length || value.length > 100) throw new Error(`${where} must list 1 to 100 files or directories`);
    const list = value.map((p, i) => packagePath(p, `${where}[${i}]`));
    if (list.includes("space.yaml")) throw new Error(`${where} must not name space.yaml: the manifest is always included`);
    return list;
  };
  return { install: commands(b.install, "build.install"), run: commands(b.run, "build.run"), include: paths(b.include, "build.include"), ...(b.source === undefined ? {} : { source: paths(b.source, "build.source") }) };
}

function labels(raw: unknown, where: string): string[] {
  if (!Array.isArray(raw) || raw.length > 100) throw new Error(`${where} must be a list of at most 100 feature descriptions`);
  const list = raw.map((value, i) => text(value, `${where}[${i}]`));
  if (new Set(list).size !== list.length) throw new Error(`${where} contains duplicates`);
  return list;
}
