import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunRegistry } from "../agents/runs.ts";
import { removeTemp } from "../testing.ts";
import { createDevelopRoutes } from "./api.ts";
import { oneLine, projectSkills } from "./commands.ts";
import { FileIndex, GREP_LIMITS, clipLine, listFiles, matchLines, rankPaths, subsequence, tier, walkFiles, withDirs, wordPrefix } from "./files-search.ts";
import { DevelopService } from "./service.ts";
import { DevelopStore } from "./store.ts";

/**
 * The composer's `@` search and `/` skills (docs/develop.md#composer): the ranking on its own, then
 * the listing and the routes on real directories and git repositories in a temporary folder.
 */

setDefaultTimeout(30_000);

async function git(cwd: string, ...args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
}

const entries = (...paths: string[]) => withDirs(paths);
const names = (hits: { path: string }[]) => hits.map((h) => h.path);

describe("ranking", () => {
  test("word prefixes: after a separator, a camelCase hump or a digit run", () => {
    expect(wordPrefix("DevelopComposer.tsx", "comp")).toBe(true);
    expect(wordPrefix("files-search.ts", "sea")).toBe(true);
    expect(wordPrefix("my_file.ts", "file")).toBe(true);
    expect(wordPrefix("v2router.ts", "2r")).toBe(true);
    expect(wordPrefix("composer.ts", "omp")).toBe(false);
    expect(subsequence("develop-composer.tsx", "dcmp")).toBe(true);
    expect(subsequence("abc", "acb")).toBe(false);
  });

  test("tiers: exact name, name prefix, word prefix, in the name, in the path, subsequence", () => {
    expect(tier("src/api.ts", "api.ts")).toBe(0);
    expect(tier("src/api.ts", "api")).toBe(1);
    expect(tier("src/web/develop-api.ts", "api")).toBe(2);
    expect(tier("src/web/rapid.ts", "api")).toBe(3);
    expect(tier("src/api/index.ts", "api")).toBe(4);
    expect(tier("src/a-p-i.ts", "api")).toBe(5);
    expect(tier("app/pi.ts", "api")).toBe(6);
    expect(tier("src/zzz.ts", "api")).toBe(-1);
    // A query with a slash is matched against the path.
    expect(tier("src/web/App.tsx", "src/web/app.tsx")).toBe(0);
    expect(tier("src/web/App.tsx", "src/we")).toBe(1);
    expect(tier("src/web/App.tsx", "web/app")).toBe(2);
    expect(tier("src/web/App.tsx", "eb/ap")).toBe(3);
  });

  test("a name stored decomposed is found as it is typed, and answered as it is stored", () => {
    const all = entries("docs/Café.md".normalize("NFD"), "한글/a.ts".normalize("NFD"));
    expect(names(rankPaths(all, "café"))).toEqual(["docs/Café.md".normalize("NFD")]);
    expect(names(rankPaths(all, "한글"))[0]).toBe("한글".normalize("NFD"));
    expect(names(rankPaths(entries("Café.md"), "café".normalize("NFD")))).toEqual(["Café.md"]);
  });

  test("the best first; ties go to the shallower and shorter path", () => {
    const all = entries("src/web/develop-api.ts", "src/api.ts", "api.ts", "docs/rapid.md", "src/api/index.ts", "lib/deep/api.ts");
    expect(names(rankPaths(all, "api"))).toEqual(["src/api", "api.ts", "src/api.ts", "lib/deep/api.ts", "src/web/develop-api.ts", "docs/rapid.md", "src/api/index.ts"]);
    expect(rankPaths(all, "src/api")[0]).toEqual({ path: "src/api", dir: true });
    expect(names(rankPaths(all, "API.TS")).slice(0, 2)).toEqual(["api.ts", "src/api.ts"]);
    expect(rankPaths(all, "api", 2)).toHaveLength(2);
  });

  test("an empty query lists the top: directories, then files, then deeper", () => {
    expect(names(rankPaths(entries("b.ts", "src/a.ts", "a.md"), ""))).toEqual(["src", "a.md", "b.ts", "src/a.ts"]);
  });

  test("withDirs takes a nested repository, which git names with a slash, as a directory", () => {
    expect(withDirs(["a.ts", "nested/"])).toEqual([{ path: "a.ts", dir: false }, { path: "nested", dir: true }]);
  });

  test("withDirs adds every directory above a file once", () => {
    expect(withDirs(["a/b/c.ts", "a/d.ts"])).toEqual([
      { path: "a/b/c.ts", dir: false },
      { path: "a/d.ts", dir: false },
      { path: "a", dir: true },
      { path: "a/b", dir: true },
    ]);
  });

  test("a hundred thousand paths rank in well under a second", () => {
    const many = withDirs(Array.from({ length: 100_000 }, (_, i) => `pkg${i % 300}/src/module${i}/file${i}.ts`));
    const t0 = performance.now();
    const hits = rankPaths(many, "file9999");
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(hits[0]!.path).toBe("pkg99/src/module9999/file9999.ts");
  });
});

describe("text search", () => {
  test("lines that hold the query, any case, at most so many per file", () => {
    expect(matchLines("one\nTwo two\nthree", "two")).toEqual([{ line: 2, text: "Two two" }]);
    expect(matchLines("a\r\nab\r\nabc", "ab")).toEqual([{ line: 2, text: "ab" }, { line: 3, text: "abc" }]);
    expect(matchLines("x\nx\nx", "x", 2).map((m) => m.line)).toEqual([1, 2]);
    expect(matchLines("nothing", "zz")).toEqual([]);
  });
  test("a long line is cut around the match", () => {
    const long = `${"a".repeat(500)}NEEDLE${"b".repeat(500)}`;
    const cut = clipLine(long, 500, 6);
    expect(cut).toContain("NEEDLE");
    expect(cut.startsWith("…")).toBe(true);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(GREP_LIMITS.line + 2);
    expect(clipLine("short\tline", 0, 5)).toBe("short  line");
  });
});

describe("listing and the routes", () => {
  let root = "";
  let repo = "";
  let plain = "";
  let outside = "";
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  let caller: string | null = null;
  const db = new Database(":memory:");
  const runs = new RunRegistry(db);
  let develop: DevelopService;
  const ids = { repo: 0, plain: 0, gone: 0 };

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "space-develop-files-")));
    outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "not yours\n");
    // A git repository: tracked files, an untracked one, an ignored one and a link out of it.
    repo = join(root, "repo");
    await mkdir(join(repo, "src", "web"), { recursive: true });
    await mkdir(join(repo, "node_modules", "dep"), { recursive: true });
    await mkdir(join(repo, ".claude", "skills", "release"), { recursive: true });
    await mkdir(join(repo, ".claude", "skills", "odd"), { recursive: true });
    await writeFile(join(repo, ".gitignore"), "node_modules/\n*.log\n");
    await writeFile(join(repo, "README.md"), "x\n");
    await writeFile(join(repo, "src", "api.ts"), "x\n");
    await writeFile(join(repo, "src", "web", "DevelopComposer.tsx"), "x\n");
    await writeFile(join(repo, "node_modules", "dep", "api.js"), "x\n");
    await writeFile(join(repo, "debug.log"), "x\n");
    await writeFile(join(repo, ".claude", "skills", "release", "SKILL.md"), "---\nname: release\ndescription: \"Cut a release:\n tag and notes\"\n---\nSteps\n");
    await writeFile(join(repo, ".claude", "skills", "odd", "SKILL.md"), "no frontmatter\n");
    for (let i = 0; i < 300; i++) await writeFile(join(repo, "src", `gen${i}.ts`), "x\n");
    // For the text search: a line to find, and a binary file that holds the same words.
    await writeFile(join(repo, "src", "limiter.ts"), "const a = 1;\nexport const RATE_LIMIT = 5; // Rate limit per minute\n");
    await writeFile(join(repo, "src", "blob.bin"), Buffer.from("rate limit\0\x01\x02"));
    await git(repo, "init", "-q");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "one");
    await writeFile(join(repo, "src", "untracked.ts"), "x\n");
    if (process.platform !== "win32") {
      await symlink(join(outside, "secret.txt"), join(repo, "secret-link.txt"));
      await mkdir(join(outside, "skill"), { recursive: true });
      await writeFile(join(outside, "skill", "SKILL.md"), "---\nname: stolen\n---\n");
      await symlink(join(outside, "skill"), join(repo, ".claude", "skills", "linked"));
    }
    // A plain directory: walked, its heavy directories skipped.
    plain = join(root, "plain");
    await mkdir(join(plain, "notes", "2026"), { recursive: true });
    await mkdir(join(plain, "node_modules", "x"), { recursive: true });
    await writeFile(join(plain, "notes", "2026", "plan.md"), "x\n");
    await writeFile(join(plain, "node_modules", "x", "plan.js"), "x\n");

    develop = new DevelopService({ store: new DevelopStore(db), runs, worktrees: { add: async () => { throw new Error("no worktrees here"); }, get: () => undefined } });
    const addSession = async (path: string) => {
      const p = await develop.addProject(path);
      return develop.createSession({ projectId: p.id, mode: "checkout" });
    };
    ids.repo = (await addSession(repo)).id;
    ids.plain = (await addSession(plain)).id;
    const gone = join(root, "gone");
    await mkdir(gone);
    ids.gone = (await addSession(gone)).id;
    await removeTemp(gone);
    const routes = createDevelopRoutes({ service: develop, callerApp: async () => caller, runtimes: () => ({ claude: { kind: "claude-code", plan: true, effort: true, steer: true, fork: true, compact: true, aside: true } }) });
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    server.stop(true);
    develop.close();
    await runs.shutdown(0);
    db.close();
    await removeTemp(root);
  });

  const get = async <T = Record<string, unknown>>(path: string): Promise<{ status: number; body: T }> => {
    const r = await fetch(`${base}${path}`);
    return { status: r.status, body: (await r.json()) as T };
  };
  type Files = { files: { path: string; dir: boolean }[]; source: string; truncated: boolean; error?: string };

  test("a repository is listed by git: tracked and untracked, not ignored", async () => {
    const list = await listFiles(repo);
    expect(list.source).toBe("git");
    const paths = list.entries.map((e) => e.path);
    expect(paths).toContain("src/untracked.ts");
    expect(paths).toContain("src/web");
    expect(paths.some((p) => p.startsWith("node_modules"))).toBe(false);
    expect(paths).not.toContain("debug.log");
  });

  test("a plain directory is walked without its heavy directories, within the bounds", async () => {
    const list = await listFiles(plain);
    expect(list.source).toBe("walk");
    expect(list.entries.map((e) => e.path).sort()).toEqual(["notes", "notes/2026", "notes/2026/plan.md"]);
    const small = await walkFiles(plain, { entries: 2, depth: 12, ms: 2_000 });
    expect(small).toEqual({ entries: [{ path: "notes", dir: true }, { path: "notes/2026", dir: true }], truncated: true });
    expect((await walkFiles(plain, { entries: 100, depth: 1, ms: 2_000 })).truncated).toBe(true);
  });

  test("GET …/grep finds the files' lines, not a binary file's nor a link's out of the session", async () => {
    type Grep = { matches: { path: string; line: number; text: string }[]; files: number; truncated: boolean; error?: string };
    const r = await get<Grep>(`/api/develop/sessions/${ids.repo}/grep?q=rate%20LIMIT`);
    expect(r.status).toBe(200);
    expect(r.body.matches).toEqual([{ path: "src/limiter.ts", line: 2, text: "export const RATE_LIMIT = 5; // Rate limit per minute" }]);
    expect(r.body.files).toBeGreaterThan(300);
    expect((await get<Grep>(`/api/develop/sessions/${ids.repo}/grep?q=not%20yours`)).body.matches).toEqual([]);
    expect((await get<Grep>(`/api/develop/sessions/${ids.repo}/grep?q=a`)).status).toBe(400);
    expect((await get<Grep>(`/api/develop/sessions/${ids.repo}/grep?q=a%00b`)).status).toBe(400);
    expect((await get<Grep>(`/api/develop/sessions/${ids.gone}/grep?q=rate`)).status).toBe(409);
    caller = "some-app";
    expect((await get<Grep>(`/api/develop/sessions/${ids.repo}/grep?q=rate`)).status).toBe(403);
    caller = null;
  });

  test("GET …/files ranks the session's files", async () => {
    const r = await get<Files>(`/api/develop/sessions/${ids.repo}/files?q=comp`);
    expect(r.status).toBe(200);
    expect(r.body.files[0]).toEqual({ path: "src/web/DevelopComposer.tsx", dir: false });
    const api = await get<Files>(`/api/develop/sessions/${ids.repo}/files?q=api`);
    expect(api.body.files.map((f) => f.path)).toEqual(["src/api.ts"]);
    const dirs = await get<Files>(`/api/develop/sessions/${ids.repo}/files?q=src/we`);
    expect(dirs.body.files[0]).toEqual({ path: "src/web", dir: true });
    const top = await get<Files>(`/api/develop/sessions/${ids.repo}/files`);
    expect(top.body.files.length).toBe(50);
    expect(top.body.files[0]!.dir).toBe(true);
    const walked = await get<Files>(`/api/develop/sessions/${ids.plain}/files?q=plan`);
    expect(walked.body).toMatchObject({ source: "walk", files: [{ path: "notes/2026/plan.md", dir: false }] });
  });

  test("nothing outside the session: no traversal, no link out", async () => {
    for (const q of ["../outside/secret.txt", "..", "/etc/passwd", "secret"]) {
      const r = await get<Files>(`/api/develop/sessions/${ids.repo}/files?q=${encodeURIComponent(q)}`);
      expect(r.status).toBe(200);
      expect(r.body.files.some((f) => f.path.includes("..") || f.path.startsWith("/") || f.path.includes("secret"))).toBe(false);
    }
    expect((await get(`/api/develop/sessions/${ids.repo}/files?q=%00`)).status).toBe(400);
  });

  test.skipIf(process.platform === "win32")("a symlink out of the project is left out of the answer, though git lists it", async () => {
    expect((await listFiles(repo)).entries.map((e) => e.path)).toContain("secret-link.txt");
    const index = new FileIndex();
    expect((await index.search(repo, [repo], "secret-link")).files).toEqual([]);
  });

  test("unknown, gone and someone else's sessions are refused", async () => {
    expect((await get("/api/develop/sessions/9999/files?q=a")).status).toBe(404);
    expect((await get(`/api/develop/sessions/${ids.gone}/files?q=a`)).status).toBe(409);
    expect((await get("/api/develop/sessions/x/files")).status).toBe(400);
    caller = "notes";
    expect((await get(`/api/develop/sessions/${ids.repo}/files?q=a`)).status).toBe(403);
    expect((await get(`/api/develop/sessions/${ids.repo}/commands`)).status).toBe(403);
    caller = null;
  });

  test("reading a session's files prepares no turn, and is not refused while its CLI is open", async () => {
    const asked: string[] = [];
    const service = new DevelopService({
      store: new DevelopStore(db),
      runs,
      worktrees: { add: async () => { throw new Error("no worktrees here"); }, get: () => undefined },
      cli: { isOpen: () => true } as never,
      hooks: { gate: () => { asked.push("budget"); return undefined; } } as never,
      turns: { before: async () => { asked.push("snapshot"); }, started: () => {} },
    });
    const routes = createDevelopRoutes({ service, callerApp: async () => null });
    for (const what of ["files?q=api", "grep?q=rate", "commands"]) {
      const route = routes[`/api/develop/sessions/:id/${what.split("?")[0]}`]!.GET!;
      const r = await route(Object.assign(new Request(`http://x/api/develop/sessions/${ids.repo}/${what}`), { params: { id: String(ids.repo) } }) as never, server as never);
      expect([what, r.status]).toEqual([what, 200]);
    }
    expect(asked).toEqual([]);
    expect((await service.turn(ids.repo)).ok).toBe(false);
    service.close();
  });

  test("GET …/commands: the project's skills, read safely, and what each runtime can do", async () => {
    const r = await get<{ skills: { name: string; description: string; file: string }[]; runtimes: Record<string, unknown> }>(`/api/develop/sessions/${ids.repo}/commands`);
    expect(r.status).toBe(200);
    expect(r.body.skills).toEqual([
      { name: "odd", description: "", file: ".claude/skills/odd/SKILL.md" },
      { name: "release", description: "Cut a release: tag and notes", file: ".claude/skills/release/SKILL.md" },
    ]);
    expect(r.body.runtimes).toEqual({ claude: { kind: "claude-code", plan: true, effort: true, steer: true, fork: true, compact: true, aside: true } });
    expect((await get<{ skills: unknown[] }>(`/api/develop/sessions/${ids.plain}/commands`)).body.skills).toEqual([]);
  });

  test("a skill's words are one line and short", async () => {
    expect(oneLine("a\n\tb\x00c   d", 100)).toBe("a b c d");
    expect(oneLine("x".repeat(20), 10)).toBe(`${"x".repeat(9)}…`);
    expect(await projectSkills(join(root, "nowhere"))).toEqual([]);
  });
});
