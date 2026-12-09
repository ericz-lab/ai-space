import { isAbsolute, resolve } from "node:path";
import type { ProjectView, SessionView } from "../space/develop/service.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { ago } from "./output.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space develop` (docs/develop.md#the-command): the Develop page's projects and sessions. A project
 * is a directory on the Server's machine; a session works in its checkout or in a new worktree of
 * it. Talking to the Developer is the page's; here the sessions are listed, made, read and archived.
 */

const idOf = (raw: string, what: string): number => {
  const id = Number(raw.replace(/^#/, ""));
  if (!Number.isInteger(id) || id <= 0) throw new UsageError(`${raw} is not a ${what}'s number`);
  return id;
};

/** A path as typed, made absolute where it was typed (`~` is the home directory). */
function pathArg(ctx: Ctx, raw: string): string {
  const home = ctx.io.env.HOME ?? "";
  const expanded = (raw === "~" || raw.startsWith("~/")) && home ? `${home}${raw.slice(1)}` : raw;
  return isAbsolute(expanded) ? expanded : resolve(ctx.io.cwd, expanded);
}

const PERMISSIONS = ["ask", "edit", "plan", "full"];

const sessionTable = (ctx: Ctx, sessions: SessionView[]) => {
  const now = Date.now();
  ctx.print.table(sessions, [
    { title: "id", get: (s) => s.id, align: "right" },
    { title: "project", get: (s) => s.projectName },
    { title: "title", get: (s) => s.title || "(untitled)" },
    { title: "where", get: (s) => (s.kind === "worktree" ? `worktree ${s.branch ?? "?"}` : "checkout") },
    { title: "state", get: (s) => `${s.state}${s.unread ? " · unread" : ""}${s.missing ? " · directory gone" : ""}` },
    { title: "active", get: (s) => ago(s.lastActiveAt, now) },
  ], "no sessions");
};

const ls = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  noMore(positional, 0);
  const r = await (await ctx.client()).get<{ projects: ProjectView[] }>("/api/develop/projects");
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.table(r.projects, [
    { title: "id", get: (p) => p.id, align: "right" },
    { title: "name", get: (p) => `${p.name}${p.pinned ? " (pinned)" : ""}` },
    { title: "sessions", get: (p) => p.sessions, align: "right" },
    { title: "path", get: (p) => `${p.path}${p.missing ? " (gone)" : ""}` },
  ], "no projects: `space develop add PATH` adds one");
  return 0;
};

const add = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { name: { kind: "value" } });
  const path = pathArg(ctx, need(positional, 0, "PATH"));
  noMore(positional, 1);
  const r = await (await ctx.client()).post<{ project: ProjectView }>("/api/develop/projects", { path, ...(flags.name ? { name: flags.name } : {}) });
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.line(`Project #${r.project.id} "${r.project.name}": ${r.project.path}`);
  return 0;
};

const rm = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const id = idOf(need(positional, 0, "PROJECT"), "project");
  noMore(positional, 1);
  const r = await (await ctx.client()).delete<{ sessions: number }>(`/api/develop/projects/${id}`);
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.line(`Project #${id} forgotten with ${r.sessions} session${r.sessions === 1 ? "" : "s"}; no file was touched.`);
  return 0;
};

const sessionsLs = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { project: { kind: "value" }, archived: { kind: "bool" } });
  noMore(positional, 0);
  const q = new URLSearchParams();
  if (flags.project) q.set("project", String(idOf(flags.project, "project")));
  if (flags.archived) q.set("archived", "1");
  const r = await (await ctx.client()).get<{ sessions: SessionView[] }>(`/api/develop/sessions${q.size ? `?${q}` : ""}`);
  if (ctx.flags.json) return ctx.print.data(r), 0;
  sessionTable(ctx, r.sessions);
  return 0;
};

const sessionsNew = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { worktree: { kind: "bool" }, branch: { kind: "value" }, title: { kind: "value" }, model: { kind: "value" }, permission: { kind: "value" }, effort: { kind: "value" } });
  const project = idOf(need(positional, 0, "PROJECT"), "project");
  noMore(positional, 1);
  if (flags.branch && !flags.worktree) throw new UsageError("--branch names a new worktree's branch: add --worktree");
  if (flags.permission && !PERMISSIONS.includes(flags.permission)) throw new UsageError(`--permission takes ${PERMISSIONS.join(", ")}`);
  const body = {
    project,
    mode: flags.worktree ? "worktree" : "checkout",
    ...(flags.branch ? { branch: flags.branch } : {}),
    ...(flags.title ? { title: flags.title } : {}),
    ...(flags.model ? { model: flags.model } : {}),
    ...(flags.permission ? { permission: flags.permission } : {}),
    ...(flags.effort ? { effort: flags.effort } : {}),
  };
  const r = await (await ctx.client()).post<{ session: SessionView }>("/api/develop/sessions", body);
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const s = r.session;
  ctx.print.line(s.cwd);
  ctx.print.line(`Session #${s.id} in ${s.projectName}, ${s.kind === "worktree" ? `on the new worktree's branch ${s.branch}` : "on the checkout"}; open it on the Develop page (#develop=${s.id}).`);
  return 0;
};

const sessionsShow = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const id = idOf(need(positional, 0, "ID"), "session");
  noMore(positional, 1);
  const r = await (await ctx.client()).get<{ session: SessionView }>(`/api/develop/sessions/${id}`);
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const s = r.session;
  ctx.print.line(`Session #${s.id}: ${s.title || "(untitled)"}`);
  ctx.print.line(`  project     ${s.projectName} (#${s.projectId})`);
  ctx.print.line(`  directory   ${s.cwd}${s.missing ? " (gone)" : ""}`);
  ctx.print.line(`  where       ${s.kind === "worktree" ? `worktree #${s.worktreeId}, branch ${s.branch ?? "?"}` : "checkout"}`);
  ctx.print.line(`  state       ${s.state}${s.unread ? " · unread" : ""}${s.archived ? " · archived" : ""}${s.pinned ? " · pinned" : ""}`);
  ctx.print.line(`  model       ${s.model ?? "default"} · permission ${s.permission}${s.effort ? ` · effort ${s.effort}` : ""}`);
  ctx.print.line(`  session     ${s.sid ?? "-"}${s.runtime ? ` on ${s.runtime}` : ""}`);
  ctx.print.line(`  active      ${ago(s.lastActiveAt)} · made ${ago(s.createdAt)}`);
  return 0;
};

const sessionsArchive = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { undo: { kind: "bool" } });
  const id = idOf(need(positional, 0, "ID"), "session");
  noMore(positional, 1);
  const r = await (await ctx.client()).patch<{ session: SessionView }>(`/api/develop/sessions/${id}`, { archived: !flags.undo });
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.line(`Session #${id} ${flags.undo ? "back from the archive" : "archived"}.`);
  return 0;
};

const SESSION_VERBS: Record<string, (ctx: Ctx, argv: string[]) => Promise<number>> = { ls: sessionsLs, new: sessionsNew, show: sessionsShow, archive: sessionsArchive };

const sessions = async (ctx: Ctx, argv: string[]) => {
  const [verb, ...rest] = argv;
  if (verb === undefined || verb.startsWith("-")) return sessionsLs(ctx, argv);
  const run = SESSION_VERBS[verb];
  if (!run) throw new UsageError(`space develop sessions takes ${Object.keys(SESSION_VERBS).join(", ")}, not ${verb}`);
  return run(ctx, rest);
};

export const developNoun: Noun = {
  name: "develop",
  summary: "the Develop page's projects and sessions: directories to work in with the Developer (docs/develop.md)",
  defaultVerb: "ls",
  verbs: {
    ls: { usage: "", summary: "the projects: their names, paths and open sessions", run: ls },
    add: { usage: "PATH [--name NAME]", summary: "add a directory of the Server's machine as a project", run: add },
    rm: { usage: "PROJECT", summary: "forget a project and its sessions; its files and worktrees stay", run: rm },
    sessions: {
      usage: "[ls [--project ID] [--archived] | new PROJECT [--worktree [--branch NAME]] [--title T] [--model M] [--permission ask|edit|plan|full] [--effort E] | show ID | archive ID [--undo]]",
      summary: "the sessions, newest first; make one on the checkout or a new worktree, read one, archive one",
      run: sessions,
    },
  },
};
