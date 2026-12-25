import { existsSync } from "node:fs";
import { appendFile, cp, mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { isOperator } from "../auth/caller.ts";
import { SPACE_ROOT } from "../paths.ts";
import { whichUsable } from "../host-tools.ts";
import type { PackageInstaller } from "./install.ts";
import type { PackageLifecycle } from "./lifecycle.ts";
import { parsePackageManifest } from "./manifest.ts";
import { buildRelease, readSourceManifest, ReleaseError, SOURCE_EXCLUDE } from "./release.ts";
import type { PackageStore } from "./store.ts";
import { newerVersion } from "../version-compare.ts";
import type { Workspace } from "../workspace.ts";
import { bodyFields } from "../decode.ts";
import { turnEnded } from "../permissions/run-gate.ts";

/**
 * Apps made and changed inside ai-space (docs/app-studio.md): no GitHub, no coding tool outside
 * the product. An app's source is `<workspace>/app-src/<app>/`, made from the package template;
 * `build` packs it as it is into a `.spaceapp` (source included) and installs it through the
 * package installer, or upgrades the installed one, raising the patch version each time. Whoever
 * changes the source in between (the Space Assistant in a chat, the user in the web terminal, an
 * editor) does it on this machine; the package lifecycle keeps the previous version for a rollback.
 *
 *   GET  /api/studio/apps                    owner: the apps with a spec-2 source, installed version, changed since the last build
 *   POST /api/studio/apps        {name, title?, description?}   owner: make the source from the template, build and install it
 *   POST /api/studio/apps/:app/build                            owner: pack the source and install or upgrade
 */

export const PACKAGE_TEMPLATE = join(SPACE_ROOT, "skills", "space-app", "package-template");
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PLACEHOLDERS = { name: "my-app", title: "My App", description: "One sentence saying what the app does." };
/** Never packed: version control, dependencies installed in place, local secrets, earlier builds. */
const EXCLUDE = SOURCE_EXCLUDE;

export class StudioError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export type StudioDeps = {
  ws: Workspace;
  installer: PackageInstaller;
  lifecycle: PackageLifecycle;
  store: PackageStore;
  /** What `POST /api/packages` does after a first install: register the app with the Space. */
  activate: (app: string) => Promise<void>;
  templateDir?: string;
  log?: (line: string) => void;
};

export const sourceDir = (ws: Workspace, app: string) => join(ws.home, "app-src", app);

/** Every file under `dir`, never descending into a name in `skip` (dependencies and Git history are large). */
async function files(dir: string, skip: Set<string> = new Set(), rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await files(dir, skip, p)));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/**
 * One template file with the placeholders replaced, each written the way its file reads it: a YAML
 * scalar is quoted (a title or description holding ": " or "#" would otherwise break space.yaml), a
 * script gets the text escaped for its string literal, a page gets it HTML-escaped. The name needs
 * none of this: NAME_RE allows no special characters.
 */
export function fillTemplate(file: string, text: string, v: { name: string; title: string; description: string }): string {
  const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  const html = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inString = (s: string) => JSON.stringify(s).slice(1, -1);
  let out = text;
  if (ext === "yaml" || ext === "yml") {
    out = out
      .replace(new RegExp(`^(\\s*description:\\s*)${escapeRe(PLACEHOLDERS.description)}\\s*$`, "gm"), (_, k) => k + JSON.stringify(v.description))
      .replace(new RegExp(`^(\\s*title:\\s*)${escapeRe(PLACEHOLDERS.title)}\\s*$`, "gm"), (_, k) => k + JSON.stringify(v.title));
  }
  const enc = ext === "ts" || ext === "js" || ext === "tsx" || ext === "json" ? inString : ext === "html" ? html : (s: string) => s;
  // The description first: it contains the title's placeholder words in no template, but keep the order fixed.
  return out.replaceAll(PLACEHOLDERS.description, enc(v.description)).replaceAll(PLACEHOLDERS.title, enc(v.title)).replaceAll(PLACEHOLDERS.name, v.name);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The name a new app gets, or why it cannot. */
export function newAppName(d: Pick<StudioDeps, "ws" | "store">, raw: string): string {
  const name = raw.trim();
  if (!NAME_RE.test(name)) throw new StudioError("the name must be lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit");
  if (d.store.installed(name)) throw new StudioError(`an app named ${name} is already installed`, 409);
  const dir = sourceDir(d.ws, name);
  if (existsSync(dir)) throw new StudioError(`${dir} already exists`, 409);
  return name;
}

/** The source of a new app, from the package template. A local Git history when git is installed; never a remote. */
export async function createSource(d: StudioDeps, input: { name: string; title?: string; description?: string }): Promise<string> {
  const name = newAppName(d, input.name);
  const dir = sourceDir(d.ws, name);
  const title = input.title?.trim() || name;
  const description = input.description?.trim().replace(/\s+/g, " ").slice(0, 300) || `${title}, made in ai-space.`;
  await mkdir(join(d.ws.home, "app-src"), { recursive: true });
  await cp(d.templateDir ?? PACKAGE_TEMPLATE, dir, { recursive: true });
  for (const f of await files(dir)) {
    const text = await Bun.file(join(dir, f)).text();
    const filled = fillTemplate(f, text, { name, title, description: description.replace(/"/g, "'") });
    if (filled !== text) await Bun.write(join(dir, f), filled);
  }
  const git = whichUsable("git");
  if (git) {
    const run = (args: string[]) => Bun.spawnSync([git, ...args], { cwd: dir, stdout: "ignore", stderr: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "ai-space", GIT_AUTHOR_EMAIL: "ai-space@localhost", GIT_COMMITTER_NAME: "ai-space", GIT_COMMITTER_EMAIL: "ai-space@localhost" } });
    if (run(["init", "-q"]).exitCode === 0) {
      run(["add", "-A"]);
      run(["commit", "-qm", "New app from the ai-space template"]);
    }
  }
  d.log?.(`created ${dir}`);
  return dir;
}

/** `major.minor.patch` with the patch raised. */
export function nextPatch(version: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new StudioError(`version ${version} is not major.minor.patch`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

/** An app's source and the declaration it is built from, or why it cannot be. */
export async function sourceOf(ws: Workspace, app: string) {
  if (!NAME_RE.test(app)) throw new StudioError("bad app name");
  const dir = sourceDir(ws, app);
  if (!existsSync(join(dir, "space.yaml")) && !existsSync(join(dir, "space.release.yaml"))) throw new StudioError(`no source at ${dir}`, 404);
  const source = await readSourceManifest(dir).catch((e: Error) => {
    throw new StudioError(`space.yaml: ${e.message}`);
  });
  if (source.manifest.app !== app) throw new StudioError(`space.yaml names the app ${source.manifest.app}, not ${app}`);
  return { dir, ...source };
}

export type BuildResult = { app: string; version: string; action: "installed" | "upgraded"; package: string };

/**
 * Pack the source and install it, or upgrade the installed app. The version in the declaration
 * (`space.release.yaml` when the checkout has one, else `space.yaml`) is raised when it is not above
 * the installed one, and written back, so the source says what runs. A declaration with a `build:`
 * section is built in a scratch copy first (packages/release.ts); its log goes to
 * `logs/<app>/build.log`, and a failed build installs nothing and keeps what runs.
 */
export async function buildSource(d: StudioDeps, app: string): Promise<BuildResult> {
  const { dir, ...source } = await sourceOf(d.ws, app);
  let { manifest } = source;
  const installed = d.store.installed(app);
  if (installed && !newerVersion(manifest.version, installed.version)) {
    const version = nextPatch(installed.version);
    const yaml = source.yaml.replace(/^version:\s*\S+/m, `version: ${version}`);
    await Bun.write(source.file, yaml);
    manifest = parsePackageManifest(yaml);
  }

  const outDir = join(d.ws.run, "studio");
  await mkdir(outDir, { recursive: true });
  const logFile = join(d.ws.logs, app, "build.log");
  await mkdir(join(d.ws.logs, app), { recursive: true });
  await appendFile(logFile, `\n== ${new Date().toISOString()} build ${app} ${manifest.version}\n`);
  let output: string;
  try {
    const release = await buildRelease({ dir, outDir, variants: ["source"], workRoot: outDir, fileName: (_v, name, version) => `${name}-${version}.spaceapp`, log: (line) => d.log?.(line) });
    await appendFile(logFile, release.log);
    output = release.packages[0]!.path;
  } catch (e) {
    if (e instanceof ReleaseError) await appendFile(logFile, e.log);
    throw new StudioError(`${manifest.build ? "build" : "pack"}: ${(e as Error).message} (log: ${logFile})`);
  }
  const bytes = new Uint8Array(await Bun.file(output).arrayBuffer());
  d.log?.(`${installed ? "upgrading" : "installing"} ${app} ${manifest.version}`);
  if (installed) {
    const change = await d.lifecycle.upgrade(bytes, { allowUnsigned: true });
    if (change.state !== "done") throw new StudioError(`upgrade failed: ${(change as { error?: string }).error ?? change.state}`, 409);
    return { app, version: manifest.version, action: "upgraded", package: output };
  }
  const op = await d.installer.install(bytes, { allowUnsigned: true });
  if (op.state !== "installed") throw new StudioError(`install failed: ${op.error ?? op.state}`, 409);
  await d.activate(app);
  return { app, version: manifest.version, action: "installed", package: output };
}

export type StudioApp = { app: string; title: string; version: string; installed: string | null; changed: boolean; dir: string };

/** Spec-2 sources under app-src, with what is installed and whether the source moved on since. */
export async function listSources(d: StudioDeps): Promise<StudioApp[]> {
  const root = join(d.ws.home, "app-src");
  const names = await readdir(root).catch(() => [] as string[]);
  const out: StudioApp[] = [];
  for (const app of names.sort()) {
    const dir = join(root, app);
    let manifest;
    try {
      manifest = (await readSourceManifest(dir)).manifest;
    } catch {
      continue; // a spec-1 checkout without a release declaration, or not an app: not the studio's
    }
    const installed = d.store.installed(app);
    const built = installed ? await stat(join(d.ws.run, "studio", `${app}-${installed.version}.spaceapp`)).then((s) => s.mtimeMs, () => 0) : 0;
    let changed = !installed;
    if (installed) {
      for (const f of await files(dir, EXCLUDE)) {
        if ((await stat(join(dir, f))).mtimeMs > built) {
          changed = true;
          break;
        }
      }
    }
    out.push({ app, title: manifest.title ?? app, version: manifest.version, installed: installed?.version ?? null, changed, dir });
  }
  return out;
}

// Response.json without no-store, not http.ts: moving would change these answers' headers.
const json = (data: unknown, status = 200) => Response.json(data, { status });

export function createStudioRoutes(d: StudioDeps & { token: string }) {
  const guard = async (req: Request, work: () => Promise<unknown>) => {
    if (!isOperator(req, d.token)) return json({ ok: false, error: "unauthorized" }, 401);
    try {
      return json({ ok: true, ...(await work() as object) });
    } catch (e) {
      if (e instanceof StudioError) return json({ ok: false, error: e.message }, e.status);
      throw e;
    }
  };
  // One build at a time: two would race on the same source and package lifecycle.
  let busy: Promise<unknown> = Promise.resolve();
  const serial = <T>(req: Request, f: () => Promise<T>): Promise<T> => {
    const work = () => {
      if (turnEnded(req)) throw new StudioError("the turn that asked for this has ended", 409);
      return f();
    };
    const next = busy.then(work, work);
    busy = next.catch(() => {});
    return next;
  };
  return {
    "/api/studio/apps": {
      GET: (req: Request) => guard(req, async () => ({ apps: await listSources(d) })),
      POST: (req: Request) =>
        guard(req, () =>
          serial(req, async () => {
            const b = (await bodyFields(req)) ?? {};
            if (typeof b.name !== "string") throw new StudioError("name is required");
            for (const k of ["title", "description"]) if (b[k] !== undefined && b[k] !== null && typeof b[k] !== "string") throw new StudioError(`${k} must be a string`);
            const title = typeof b.title === "string" ? b.title : "";
            const description = typeof b.description === "string" ? b.description : "";
            const dir = await createSource(d, { name: b.name, ...(title ? { title } : {}), ...(description ? { description } : {}) });
            return { dir, build: await buildSource(d, b.name.trim()) };
          }),
        ),
    },
    "/api/studio/apps/:app/build": {
      POST: (req: Request & { params: Record<string, string> }) => guard(req, () => serial(req, async () => ({ build: await buildSource(d, req.params.app!) }))),
    },
  };
}

