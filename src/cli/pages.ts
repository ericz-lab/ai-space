import { readdirSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ERROR_TEXT } from "../space/pages/kinds/index.ts";
import { holdsPrivateKey, JUNK, LEFT_OUT, leftOutPath, leftOutText, maybeKey } from "../space/pages/left-out.ts";
import { originFromEnv } from "../space/pages/origin.ts";
import { need, noMore, parseArgs } from "./args.ts";
import type { Client } from "./client.ts";
import { confirm } from "./common.ts";
import { when } from "./output.ts";
import { ApiError, type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space pages …` (docs/pages.md#the-command): W-Pages built in, the wpages app's CLI as a noun of
 * `space`. `publish` sends what it can see of its caller (the agent CLI's conversation, the Space
 * agent, the folder and the path it published), so a change asked for on the page later goes back
 * into that conversation.
 */

type Site = { name: string; url: string; current: number; versions: number; files: number; bytes: number; visibility: string; kind: string; spa: boolean; updatedAt: string; createdAt: string };
type Origin = { claudeSession?: string; codexThread?: string; spaceAgent?: string; source?: string; cwd?: string };
type Version = { num: number; files: number; bytes: number; note: string; createdAt: string; current: boolean; kind: string; origin: Origin | null };

/** The Space's answer `{ ok: false, error: <code>, detail? }` as a sentence. */
async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof ApiError && e.body && typeof e.body === "object") {
      const b = e.body as { error?: unknown; detail?: unknown };
      if (typeof b.error === "string" && b.error in ERROR_TEXT) {
        throw new ApiError(e.status, `${b.error}: ${ERROR_TEXT[b.error]}${typeof b.detail === "string" && b.detail ? ` (${b.detail})` : ""}`, e.body);
      }
    }
    throw e;
  }
}

/** A folder's files as a page's paths, without what is never published (left-out.ts), which is named in `left`. */
async function walk(root: string): Promise<{ files: string[]; left: string[] }> {
  const files: string[] = [];
  const left: string[] = [];
  const visit = async (dir: string) => {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      const rel = relative(root, p).split(sep).join("/"); // a page's paths use / on every host
      if (n === "node_modules" || JUNK.test(rel)) continue;
      const folder = statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
      if (leftOutPath(rel) !== null) left.push(folder ? `${rel}/` : rel);
      else if (folder) await visit(p);
      else if (maybeKey(rel) && holdsPrivateKey(await Bun.file(p).bytes())) left.push(rel);
      else files.push(rel);
    }
  };
  await visit(root);
  return { files, left };
}

const pageName = (positional: string[], at = 0) => {
  const name = need(positional, at, "the page's name");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) throw new UsageError(`not a page name: ${name}`);
  return name;
};

const publish = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { name: { kind: "value" }, note: { kind: "value" }, secret: { kind: "bool" }, spa: { kind: "bool" } });
  const target = need(positional, 0, "a file.html, a folder or a file.zip");
  noMore(positional, 1);
  const path = resolve(ctx.io.cwd, target);
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) throw new UsageError(`no such file or folder: ${target}`);
  const form = new FormData();
  const name = basename(path.replace(/\/+$/, ""));
  if (st.isDirectory()) {
    const { files, left } = await walk(path);
    // Before the upload, so it is said also when what is left is refused.
    if (left.length) ctx.io.err(`warning ${LEFT_OUT}: ${leftOutText(left)}`);
    for (const rel of files) {
      form.append("file", Bun.file(join(path, rel)), basename(rel));
      form.append("path", rel);
    }
  } else {
    form.append("file", Bun.file(path), name);
    form.append("path", name);
  }
  form.append(flags.name ? "name" : "hint", flags.name ?? name);
  if (flags.secret) form.append("visibility", "unlisted");
  if (flags.spa) form.append("spa", "1");
  if (flags.note) form.append("note", flags.note);
  form.append("origin", JSON.stringify(originFromEnv(ctx.io.env, ctx.io.cwd, target)));
  // The client sends JSON by default: the multipart body goes as bytes with its own boundary.
  const encoded = new Response(form);
  const type = encoded.headers.get("content-type") ?? "multipart/form-data";
  const bytes = await encoded.arrayBuffer();
  const c = await ctx.client();
  const r = await call(() => c.json<{ site: Site; warnings?: { code: string; text: string }[] }>("POST", "/api/pages/sites", bytes, { binary: true, timeoutMs: 10 * 60_000, headers: { "content-type": type } }));
  if (ctx.flags.json) ctx.print.data(r.site);
  else ctx.print.line(`${r.site.url}  (version ${r.site.current}, ${r.site.files} files)`);
  // Published, but something in it will not show as meant: say what, on stderr.
  for (const w of r.warnings ?? []) ctx.io.err(`warning ${w.code}: ${w.text}`);
  return 0;
};

const ls = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  noMore(positional, 0);
  const c = await ctx.client();
  const r = await call(() => c.get<{ sites: Site[] }>("/api/pages/sites"));
  if (ctx.flags.json) return ctx.print.data(r.sites), 0;
  ctx.print.table(r.sites, [
    { title: "NAME", get: (s) => s.name },
    { title: "V", get: (s) => s.current, align: "right" },
    { title: "KIND", get: (s) => s.kind },
    { title: "VISIBILITY", get: (s) => s.visibility },
    { title: "UPDATED", get: (s) => when(s.updatedAt) },
    { title: "ADDRESS", get: (s) => s.url },
  ], "no pages yet: space pages publish <file.html | folder | file.zip>");
  return 0;
};

const fromText = (o: Origin | null) => (o ? [o.spaceAgent, o.codexThread ? `codex ${o.codexThread}` : "", o.claudeSession ? `claude ${o.claudeSession}` : "", o.source].filter(Boolean).join(", ") : "");

const versionsOf = (c: Client, name: string) => call(() => c.get<{ versions: Version[] }>(`/api/pages/sites/${name}/versions`));

const versions = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const name = pageName(positional);
  noMore(positional, 1);
  const r = await versionsOf(await ctx.client(), name);
  if (ctx.flags.json) return ctx.print.data(r.versions), 0;
  for (const v of r.versions) {
    const from = fromText(v.origin);
    ctx.print.line(`${v.current ? "*" : " "} v${v.num}  ${v.createdAt}  ${v.files} files  ${v.bytes} bytes${v.note ? `  ${v.note}` : ""}${from ? `  (from ${from})` : ""}`);
  }
  return 0;
};

const show = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const name = pageName(positional);
  noMore(positional, 1);
  const c = await ctx.client();
  const [{ site }, { versions: list }, chat] = await Promise.all([
    call(() => c.get<{ site: Site }>(`/api/pages/sites/${name}`)),
    versionsOf(c, name),
    call(() => c.get<{ conversation: { mode: string; agent: string | null; session: string | null }; threads: { resolved: boolean }[] }>(`/api/pages/sites/${name}/chat`)),
  ]);
  if (ctx.flags.json) return ctx.print.data({ site, versions: list, conversation: chat.conversation }), 0;
  const conv = chat.conversation;
  ctx.print.lines([
    `${site.name}  ${site.url}`,
    `  kind ${site.kind}, ${site.visibility}${site.spa ? ", spa" : ""}; version ${site.current} of ${site.versions} kept; ${site.files} files, ${site.bytes} bytes`,
    `  updated ${site.updatedAt}, created ${site.createdAt}`,
    `  comments: ${chat.threads.filter((t) => !t.resolved).length} open, ${chat.threads.filter((t) => t.resolved).length} resolved`,
    `  a message goes ${conv.mode === "continue" ? `into ${conv.agent ?? "the conversation"} ${conv.session ?? ""}`.trimEnd() : conv.mode === "new" ? "to a new space/page-editor conversation" : "nowhere: the Space's agents are not available"}`,
    `  latest: v${list[0]?.num ?? site.current}${list[0]?.origin ? ` from ${fromText(list[0].origin)}` : ""}`,
  ]);
  return 0;
};

const rollback = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const name = pageName(positional);
  const v = Number(need(positional, 1, "the version"));
  noMore(positional, 2);
  if (!Number.isInteger(v) || v <= 0) throw new UsageError("the version is a positive whole number");
  const c = await ctx.client();
  const r = await call(() => c.patch<{ site: Site }>(`/api/pages/sites/${name}`, { current: v }));
  if (ctx.flags.json) return ctx.print.data(r.site), 0;
  ctx.print.line(`${r.site.url} now shows version ${r.site.current}`);
  return 0;
};

const exportCmd = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { version: { kind: "value" }, to: { kind: "value" } });
  const name = pageName(positional);
  noMore(positional, 1);
  const version = flags.version === undefined ? undefined : Number(flags.version);
  if (version !== undefined && (!Number.isInteger(version) || version <= 0)) throw new UsageError("--version is a positive whole number");
  const to = flags.to ? (isAbsolute(flags.to) ? flags.to : resolve(ctx.io.cwd, flags.to)) : undefined;
  const c = await ctx.client();
  const r = await call(() => c.post<{ dir: string; version: number; files: number; missing: string[] }>(`/api/pages/sites/${name}/export`, { ...(version ? { version } : {}), ...(to ? { to } : {}) }));
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.line(`version ${r.version} of ${name}: ${r.files} files in ${r.dir}`);
  for (const m of r.missing) ctx.io.err(`missing: ${m} (its file is not in the store)`);
  ctx.print.line(`edit them there, then: space pages publish ${r.dir} --name ${name}`);
  return 0;
};

const rm = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { yes: { kind: "bool" } });
  const name = pageName(positional);
  noMore(positional, 1);
  if (!(await confirm(ctx, flags.yes, `Delete ${name} and every version of it? Its address stops working.`))) return 1;
  const c = await ctx.client();
  const r = await call(() => c.delete<{ kept?: string[] }>(`/api/pages/sites/${name}`));
  if (ctx.flags.json) ctx.print.data(r);
  else if (!ctx.flags.quiet) ctx.print.line(`deleted ${name}`);
  for (const dir of r.kept ?? []) ctx.io.err(`kept ${dir}: an agent's work on this page that was never published; remove it yourself if you do not need it`);
  return 0;
};

type Report = {
  source: string;
  dryRun: boolean;
  added: Record<"sites" | "versions" | "objects" | "threads" | "messages" | "bindings", number>;
  already: Record<"sites" | "versions" | "objects" | "threads" | "messages" | "bindings", number>;
  skipped: { item: string; reason: string }[];
  addresses: { name: string; from: string; to: string }[];
};

type BoardsReport = {
  source: string;
  dryRun: boolean;
  boards: { id: string; title: string; name: string; shapes: number; state: "new" | "updated" | "same"; url: string; left: string[] }[];
  skipped: { item: string; reason: string }[];
};

const importBoards = async (ctx: Ctx, from: string | undefined, dryRun: boolean) => {
  if (!from) throw new UsageError("import whiteboard needs --from: the app's data directory, or a copy of its main.db");
  const c = await ctx.client();
  const { report: x } = await call(() => c.post<{ report: BoardsReport }>("/api/pages/import", { app: "whiteboard", from, dryRun }, { timeoutMs: 10 * 60_000 }));
  if (ctx.flags.json) return ctx.print.data({ report: x }), 0;
  ctx.print.line(`${x.dryRun ? "Dry run: nothing written. " : ""}boards from ${x.source}:`);
  for (const b of x.boards) {
    ctx.print.line(`  ${b.state.padEnd(8)} ${b.name}  ${b.title || "(no title)"}, ${b.shapes} shapes  ${b.url}`);
    if (b.left.length) ctx.print.line(`           left out: ${b.left.join(", ")}`);
  }
  ctx.print.line(`  skipped: ${x.skipped.length}`);
  for (const s of x.skipped) ctx.print.line(`    ${s.item}: ${s.reason}`);
  return 0;
};

const importCmd = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { from: { kind: "value" }, "dry-run": { kind: "bool" } });
  const app = need(positional, 0, "wpages or whiteboard");
  noMore(positional, 1);
  if (app !== "wpages" && app !== "whiteboard") throw new UsageError(`import wpages or whiteboard, not ${app}`);
  const from = flags.from ? (isAbsolute(flags.from) ? flags.from : resolve(ctx.io.cwd, flags.from)) : undefined;
  if (app === "whiteboard") return importBoards(ctx, from, !!flags["dry-run"]);
  const c = await ctx.client();
  const r = await call(() => c.post<{ report: Report }>("/api/pages/import", { app, ...(from ? { from } : {}), dryRun: !!flags["dry-run"] }, { timeoutMs: 30 * 60_000 }));
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const x = r.report;
  const verb = x.dryRun ? "would add" : "added";
  ctx.print.line(`${x.dryRun ? "Dry run: nothing written. " : ""}wpages from ${x.source}:`);
  for (const k of ["sites", "versions", "objects", "threads", "messages", "bindings"] as const) {
    const label = k === "sites" ? "pages" : k === "objects" ? "files" : k === "threads" ? "comment threads" : k;
    ctx.print.line(`  ${`${label} ${verb}:`.padEnd(28)} ${x.added[k]}   (already here: ${x.already[k]})`);
  }
  ctx.print.line(`  skipped: ${x.skipped.length}`);
  for (const s of x.skipped) ctx.print.line(`    ${s.item}: ${s.reason}`);
  if (x.addresses.length) {
    ctx.print.line("Pages have new addresses (the Space's pages listener); the app's old ones work only while the app runs:");
    for (const a of x.addresses) ctx.print.line(`  ${a.name}: ${a.from} -> ${a.to}`);
  }
  return 0;
};

export const pagesNoun: Noun = {
  name: "pages",
  summary: "W-Pages: web pages on this machine with versions and rollback (docs/pages.md)",
  verbs: {
    publish: { usage: "FILE.html|FOLDER|FILE.zip [--name NAME] [--secret] [--spa] [--note TEXT]", summary: "publish a new page, or a new version of NAME; records the conversation that ran it", run: publish },
    ls: { usage: "", summary: "every page and its address", run: ls },
    show: { usage: "NAME", summary: "one page: address, kind, versions, comments, where a message about it goes", run: show },
    versions: { usage: "NAME", summary: "the versions kept, newest first, and which conversation published each", run: versions },
    rollback: { usage: "NAME VERSION", summary: "show an earlier version at the page's address", run: rollback },
    export: { usage: "NAME [--version N] [--to DIR]", summary: "a version's files as a folder; by default the working copy in data/pages/work/NAME", run: exportCmd },
    rm: { usage: "NAME [--yes]", summary: "delete a page and its versions; the address stops working", run: rm },
    import: { usage: "wpages|whiteboard [--from DIR] [--dry-run]", summary: "add the wpages app's pages, or the Whiteboard app's boards (--from its data folder); reads only", run: importCmd },
  },
};
