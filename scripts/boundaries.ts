#!/usr/bin/env bun
/**
 * `bun run boundaries`: the import rules between the parts of this repository, checked on the syntax
 * tree (the TypeScript parser, so type-only imports, dynamic `import()` and `require()` are told apart;
 * no regular expressions over source text).
 *
 * 1. Layers (`LAYERS`): which part may import which. A type-only import may cross any layer: it is
 *    erased from every build and is how the panel and the clients share the Server's contracts.
 * 2. Test code stays out of production: a file that is not a test must not import a test file or a
 *    test helper (`testing.ts`, `testing-*.ts`, `fake_helper.ts`).
 * 3. Browser bundles stay browser-safe: no file a browser entry reaches through value imports may
 *    import `bun`, `bun:*`, `node:*` or a Node built-in. This is what makes a `src/space` module safe to
 *    share with the panel, wherever it lives.
 * 4. A shared skill under `skills/<name>/`, and an app template inside one, is self-contained: it is
 *    linked or copied into an app's workspace, where nothing else of this checkout is beside it.
 * 5. The Electron client's tests run under the root `bun test` too (Bun 1.3 cannot leave a folder out
 *    of discovery), so what they reach imports only Bun, Node and the root's dependencies.
 * 6. A service's barrel (`src/space/<dir>/index.ts`) is what `src/index.ts` boots from; everyone else
 *    imports the file that defines the name (docs/repository-map.md#srcspace).
 *
 * A known exception goes in `ALLOWED` (rule 6: `BARREL_IMPORTERS`) with its reason; an entry that no
 * longer matches fails too, so the lists only shrink.
 */
import { builtinModules } from "node:module";
import { join, posix, resolve } from "node:path";
import ts from "typescript";

export type Layer = "entry" | "space" | "cli" | "web" | "release" | "scripts" | "deploy" | "skills" | "dev-skills" | "electron";

/** What each layer's production code may import (its own layer always). */
export const LAYERS: Record<Layer, { may: Layer[]; why: string }> = {
  entry: { may: ["space", "cli", "web"], why: "src/index.ts boots the services, the command and the panel's routes" },
  space: { may: [], why: "the Server's services: never the browser panel or the command line" },
  cli: { may: ["space"], why: "the `space` command calls into the services, never into the panel" },
  web: { may: ["space"], why: "the panel shares the Server's pure modules (rule 3 keeps them browser-safe)" },
  release: { may: ["space"], why: "the release builds read the version and paths, nothing else of the Server" },
  scripts: { may: ["space"], why: "maintenance scripts over the Server's modules" },
  deploy: { may: [], why: "deploy/feishu-oidc is a Worker isolated from the Space runtime" },
  skills: { may: [], why: "shared skills are linked into app workspaces (rule 4)" },
  "dev-skills": { may: ["web", "space", "skills"], why: "verify-space drives the panel with its own keys and the app-fix DevTools client" },
  electron: { may: ["web", "space"], why: "the desktop client bundles the panel and reads the Server's contracts" },
};

/** Known exceptions: `from` and `to` are repository paths; `why` is required. */
export const ALLOWED: { from: string; to: string; why: string }[] = [];

/** Rule 6's importers from before the rule, through a barrel instead of the defining file: only shrinks. */
export const BARREL_IMPORTERS: { from: string; to: string; why: string }[] = [
  ...["src/space/gateway/index.ts", "src/space/gateway/service.ts", "src/space/runtimes/anthropic-api.ts", "src/space/runtimes/codex-upgrade.ts", "src/space/runtimes/deepseek-harness.ts", "src/space/gateway/gateway.test.ts", "src/space/model/api.test.ts", "src/space/speech/gateway.test.ts"].map((from) => ({ from, to: "src/space/prices/index.ts", why: "before rule 6" })),
  { from: "src/cli/chat.ts", to: "src/space/chat/index.ts", why: "before rule 6" },
  { from: "src/cli/model.ts", to: "src/space/model/index.ts", why: "before rule 6" },
  { from: "src/space/peers/ledgers.ts", to: "src/space/model/index.ts", why: "before rule 6" },
  { from: "src/cli/setup/setup.ts", to: "src/space/notify/index.ts", why: "before rule 6" },
  { from: "src/space/config.ts", to: "src/space/storage/index.ts", why: "before rule 6" },
  { from: "src/space/config.ts", to: "src/space/terminal/index.ts", why: "before rule 6" },
  { from: "src/space/config.ts", to: "src/space/router/index.ts", why: "before rule 6" },
  { from: "src/space/workspace-init.ts", to: "src/space/router/index.ts", why: "before rule 6" },
  { from: "src/space/storage/backup/cli.ts", to: "src/space/panel/index.ts", why: "before rule 6" },
  { from: "src/space/speech/api.test.ts", to: "src/space/bus/index.ts", why: "before rule 6" },
];

/** Entries whose bundle runs in a browser (Bun.build or an HTML import). */
export const BROWSER_ENTRIES = [
  "src/web/main.tsx",
  "src/web/chat-widget/widget.ts",
  "src/web/feedback-widget/widget.ts",
  "src/web/app-bar/bar.ts",
  "src/web/talk/talk.ts",
  "src/web/assistant-widget/loader.ts",
  "src/web/assistant-widget/main.ts",
  "src/web/remote-desktop/desktop-preview-client.tsx",
  "src/web/widgets/widget-preview-client.tsx",
  "src/web/pages/app.ts",
  "src/web/pages/kinds/data/public.ts",
  "src/web/pages/kinds/design/public.ts",
  "src/web/pages/kinds/design-system/public.ts",
  "src/web/pages/kinds/docs/public.ts",
  "src/web/pages/kinds/motion/public.ts",
  "src/web/pages/kinds/sheets/public.ts",
  "src/web/pages/kinds/slides/public.ts",
  "src/web/pages/kinds/whiteboard/public.ts",
  "skills/space-app/package-template/public/app.ts",
  "desktop/electron/src/renderer/shell/index.tsx",
  "desktop/electron/src/renderer/panel/entry.ts",
  "desktop/electron/src/renderer/quick-chat/index.tsx",
  "desktop/electron/src/renderer/quick-order/index.tsx",
  "desktop/electron/src/renderer/shot-editor/index.tsx",
  "desktop/electron/src/renderer/permission-helper/index.tsx",
  "desktop/electron/src/renderer/voice/overlay.tsx",
  "desktop/electron/src/renderer/livedesk/overlay.tsx",
  "desktop/electron/src/renderer/overlay/ball.tsx",
  "desktop/electron/src/renderer/overlay/pet.tsx",
];

/** Directories that are copied whole into an app's source: they import only inside themselves. */
const TEMPLATES = ["skills/space-app/package-template/", "skills/space-app/templates/"];

export type Import = { spec: string; typeOnly: boolean; line: number };

export function layerOf(path: string): Layer | null {
  if (path.startsWith("src/web/")) return "web";
  if (path.startsWith("src/space/")) return "space";
  if (path.startsWith("src/cli/")) return "cli";
  if (/^src\/[^/]+$/.test(path)) return "entry";
  if (path.startsWith("release/")) return "release";
  if (path.startsWith("scripts/")) return "scripts";
  if (path.startsWith("deploy/")) return "deploy";
  if (path.startsWith("skills/")) return "skills";
  if (path.startsWith(".claude/skills/")) return "dev-skills";
  if (path.startsWith("desktop/electron/")) return "electron";
  return null;
}

export const isTest = (path: string) => /\.test\.tsx?$/.test(path);
export const isTestHelper = (path: string) => /(^|\/)(testing(-[\w-]+)?|fake_helper)\.ts$/.test(path);

/** The imports of one file: static, re-exports, `import()` and `require()` with a literal path. */
export function importsOf(path: string, text: string): Import[] {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true, kind);
  const out: Import[] = [];
  const add = (node: ts.Node, spec: ts.Expression | undefined, typeOnly: boolean) => {
    if (spec && ts.isStringLiteralLike(spec)) out.push({ spec: spec.text, typeOnly, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const c = node.importClause;
      // `import { type A }` alone is dropped by Bun's transpiler as well as by tsc: type-only.
      const named = c?.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements : undefined;
      const typeOnly = !!c && (c.isTypeOnly || (!c.name && !!named && named.length > 0 && named.every((e) => e.isTypeOnly)));
      add(node, node.moduleSpecifier, typeOnly);
    } else if (ts.isExportDeclaration(node)) {
      const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : undefined;
      add(node, node.moduleSpecifier, node.isTypeOnly || (!!named && named.length > 0 && named.every((e) => e.isTypeOnly)));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node, node.moduleReference.expression, node.isTypeOnly);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      add(node, node.arguments[0], false);
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg)) add(node, arg.literal as ts.Expression, true);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const NODE_BUILTINS = new Set(builtinModules);
/** A module only Bun or Node has: never in a browser bundle. */
export const isRuntimeModule = (spec: string) => spec === "bun" || spec.startsWith("bun:") || spec.startsWith("node:") || NODE_BUILTINS.has(spec);

/** The package a bare specifier names (`@scope/pkg/sub` → `@scope/pkg`), or null for a path. */
export function packageOf(spec: string): string | null {
  if (spec.startsWith(".") || spec.startsWith("/") || isRuntimeModule(spec)) return null;
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

export type Violation = { rule: string; from: string; line: number; to: string; message: string };

export type Graph = Map<string, { imports: (Import & { target: string | null })[] }>;

/** A repository path as every rule here spells it: `/` between parts, on Windows too. */
export const repoPath = (p: string) => posix.normalize(p.replaceAll("\\", "/"));

/** Resolves a relative import to a repository path, the way Bun does for this repository's files. */
function resolveImport(from: string, spec: string, exists: (p: string) => boolean): string | null {
  if (!spec.startsWith(".")) return null;
  const base = posix.join(posix.dirname(from), repoPath(spec));
  for (const p of [base, `${base}.ts`, `${base}.tsx`, posix.join(base, "index.ts"), posix.join(base, "index.tsx")]) if (exists(p)) return p;
  return base;
}

export function buildGraph(input: Map<string, string>): Graph {
  const files = new Map([...input].map(([path, text]) => [repoPath(path), text] as const));
  const graph: Graph = new Map();
  const exists = (p: string) => files.has(p);
  for (const [path, text] of files) {
    graph.set(path, { imports: importsOf(path, text).map((i) => ({ ...i, target: resolveImport(path, i.spec, exists) })) });
  }
  return graph;
}

/** Files reachable from `entries` through value imports. */
function closure(graph: Graph, entries: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = entries.filter((e) => graph.has(e));
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const i of graph.get(f)!.imports) if (!i.typeOnly && i.target && graph.has(i.target)) stack.push(i.target);
  }
  return seen;
}

export function check(graph: Graph, rootPackages: Set<string>): Violation[] {
  const out: Violation[] = [];
  for (const [from, { imports }] of graph) {
    const layer = layerOf(from);
    const testSide = isTest(from) || isTestHelper(from);
    const template = TEMPLATES.find((t) => from.startsWith(t));
    for (const i of imports) {
      const to = i.target;
      if (!to) continue;
      // Rule 6: a service's barrel is the boot file's; any other file imports the defining file.
      const barrel = /^(src\/space\/[^/]+\/)index\.tsx?$/.exec(to);
      if (barrel && from !== "src/index.ts" && !from.startsWith(barrel[1]!)) {
        out.push({ rule: "barrel", from, line: i.line, to, message: "only src/index.ts imports a service's index.ts; import the file that defines the name" });
      }
      // Rule 2: production code never reaches into tests.
      if (!testSide && (isTest(to) || isTestHelper(to))) {
        out.push({ rule: "test-code", from, line: i.line, to, message: "production code imports a test file or test helper" });
        continue;
      }
      // Rule 4: a template is copied alone, a skill is linked alone.
      if (template && !to.startsWith(template)) {
        out.push({ rule: "self-contained", from, line: i.line, to, message: `an app template imports only inside ${template}` });
        continue;
      }
      if (layer === "skills" && !testSide && to.split("/").slice(0, 2).join("/") !== from.split("/").slice(0, 2).join("/")) {
        out.push({ rule: "self-contained", from, line: i.line, to, message: "a shared skill imports only inside its own directory" });
        continue;
      }
      // Rule 1: layers, for production code's value imports. Tests may reach any layer's helpers.
      const target = layerOf(to);
      if (!layer || !target || target === layer || i.typeOnly || testSide) continue;
      if (layer === "skills") continue;
      if (!LAYERS[layer].may.includes(target)) {
        out.push({ rule: "layer", from, line: i.line, to, message: `${layer} may not import ${target} (${LAYERS[layer].why})` });
      }
    }
  }
  // Rule 3: browser bundles.
  for (const f of closure(graph, BROWSER_ENTRIES)) {
    for (const i of graph.get(f)!.imports) {
      if (!i.typeOnly && isRuntimeModule(i.spec)) out.push({ rule: "browser", from: f, line: i.line, to: i.spec, message: "a browser bundle reaches a Bun or Node module" });
    }
  }
  // Rule 5: the Electron client's tests under the root's `bun test`.
  const electronTests = [...graph.keys()].filter((f) => f.startsWith("desktop/electron/") && isTest(f));
  for (const f of closure(graph, electronTests)) {
    for (const i of graph.get(f)!.imports) {
      const pkg = packageOf(i.spec);
      if (!i.typeOnly && pkg && !rootPackages.has(pkg)) out.push({ rule: "electron-tests", from: f, line: i.line, to: i.spec, message: `the Electron client's tests reach ${pkg}, which only desktop/electron installs` });
    }
  }
  return out;
}

/** Applies `ALLOWED`: returns what is left, and the entries that matched nothing. */
export function applyAllowed(violations: Violation[], allowed: typeof ALLOWED): { left: Violation[]; stale: typeof ALLOWED } {
  const used = new Set<number>();
  const left = violations.filter((v) => {
    const k = allowed.findIndex((a) => a.from === v.from && a.to === v.to);
    if (k < 0) return true;
    used.add(k);
    return false;
  });
  return { left, stale: allowed.filter((_, k) => !used.has(k)) };
}

async function main(): Promise<number> {
  const root = resolve(import.meta.dir, "..");
  const listed = (await Bun.$`git ls-files -co --exclude-standard`.cwd(root).quiet().text()).split("\n");
  const files = new Map<string, string>();
  for (const f of listed) {
    if (!/\.tsx?$/.test(f) || f.endsWith(".d.ts") || f.startsWith("mobile/") || f.includes("node_modules/")) continue;
    const file = Bun.file(join(root, f));
    if (await file.exists()) files.set(f, await file.text());
  }
  const pkg = (await Bun.file(join(root, "package.json")).json()) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  const rootPackages = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
  const all = check(buildGraph(files), rootPackages);
  const layers = applyAllowed(all.filter((v) => v.rule !== "barrel"), ALLOWED);
  const barrels = applyAllowed(all.filter((v) => v.rule === "barrel"), BARREL_IMPORTERS);
  const left = [...layers.left, ...barrels.left];
  const stale = [...layers.stale, ...barrels.stale];
  for (const v of left) console.error(`${v.from}:${v.line}: [${v.rule}] imports ${v.to}: ${v.message}`);
  for (const a of stale) console.error(`scripts/boundaries.ts: exception ${a.from} -> ${a.to} matches nothing; remove it`);
  if (left.length || stale.length) {
    console.error(`\n${left.length} boundary violation(s), ${stale.length} stale exception(s). The rules are at the top of scripts/boundaries.ts.`);
    return 1;
  }
  console.log(`boundaries: ${files.size} files, no violations`);
  return 0;
}

if (import.meta.main) process.exit(await main());
