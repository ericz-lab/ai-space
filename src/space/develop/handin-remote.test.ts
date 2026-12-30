import { describe, expect, test } from "bun:test";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { personsClient } from "../auth/caller.ts";
import { RemoteDoor, remoteRoutes } from "../remote/entry.ts";
import { PairingBook } from "../remote/pairing.ts";
import type { GhRunner } from "../worktrees/pr.ts";
import { type HandInOptions, type HandInService, commitFailure, pushFailure, readable } from "./handin.ts";
import { createDevelopHandInRoutes } from "./handin-api.ts";
import { type InGit, cloned, commit, hook, look, noGh, push, repo, root, service, sh, tempRoot, windows } from "./testing-handin.ts";

/**
 * Pushing a session's work and creating its pull request (docs/develop.md#hand-in-commit-push-pull-request):
 * a bare repository as the remote and a stand-in `gh`, what a push sends and refuses, what each
 * failure says, and who may ask. Nothing here reaches GitHub.
 */

tempRoot();

describe("push", () => {
  test("a new branch gets its upstream; the next push adds to it; other branches and tags stay here", async () => {
    const { dir, bare } = await cloned("push");
    await sh(dir, "config", "push.followTags", "true");
    await writeFile(join(dir, "a.txt"), "two\n");
    const s = service(dir);
    await commit(s, "work");
    await sh(dir, "tag", "-a", "v1", "-m", "v1");
    expect((await look(s)).remote).toMatchObject({ name: "origin", pushed: null, ahead: 1, behind: 0, isDefault: false });
    const op = await push(s);
    expect(op).toMatchObject({ kind: "push", state: "done", push: { remote: "origin", branch: "work", upstreamSet: true } });
    expect(await sh(bare, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main\nrefs/heads/work");
    expect(await sh(dir, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/work");
    expect((await look(s)).remote).toMatchObject({ ahead: 0, behind: 0, pushed: (await look(s)).head });
    await writeFile(join(dir, "a.txt"), "three\n");
    await commit(s, "more");
    expect(await push(s)).toMatchObject({ state: "done", push: { upstreamSet: false } });
    expect(await sh(bare, "log", "--format=%s", "work")).toBe("more\nwork\nfirst");
  });

  test("a branch that tracks origin/main goes to its own name, never to main", async () => {
    const { dir, bare } = await cloned("tracks-main");
    await sh(dir, "checkout", "-q", "-b", "feature", "--track", "origin/main");
    await writeFile(join(dir, "a.txt"), "two\n");
    const s = service(dir);
    await commit(s, "feature");
    expect(await push(s)).toMatchObject({ state: "done", push: { branch: "feature" } });
    expect(await sh(bare, "log", "--format=%s", "main")).toBe("first");
    expect(await sh(bare, "log", "--format=%s", "feature")).toBe("feature\nfirst");
  });

  test("the default branch only when the person said so, also when only the remote knows it is", async () => {
    const { dir, bare } = await cloned("default");
    await sh(dir, "checkout", "-q", "main");
    await writeFile(join(dir, "a.txt"), "two\n");
    const s = service(dir);
    await commit(s, "on main");
    expect((await look(s)).remote?.isDefault).toBe(true);
    await expect(push(s)).rejects.toMatchObject({ status: 409, reason: "default-branch" });
    expect(await sh(bare, "log", "--format=%s", "main")).toBe("first");
    expect((await push(s, true)).state).toBe("done");
    expect(await sh(bare, "log", "--format=%s", "main")).toBe("on main\nfirst");

    await sh(dir, "checkout", "-q", "-b", "trunk");
    await sh(dir, "push", "-q", "origin", "trunk");
    await sh(bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
    await writeFile(join(dir, "a.txt"), "three\n");
    await commit(s, "on trunk");
    expect((await look(s)).remote?.isDefault).toBe(false);
    expect(await push(s)).toMatchObject({ state: "failed", reason: "default-branch" });
    expect((await push(s, true)).state).toBe("done");
  });

  test("a remote branch that went on is rejected and keeps its commits", async () => {
    const { dir, bare } = await cloned("rejected");
    const s = service(dir);
    await writeFile(join(dir, "a.txt"), "two\n");
    await commit(s, "mine");
    await push(s);
    const other = join(root, "rejected-other");
    await sh(root, "clone", "-q", "-b", "work", bare, other);
    await writeFile(join(other, "b.txt"), "theirs\n");
    await sh(other, "-c", "user.name=O", "-c", "user.email=o@o", "commit", "-qam", "theirs");
    await sh(other, "push", "-q");
    await writeFile(join(dir, "a.txt"), "three\n");
    await commit(s, "mine again");
    expect(await push(s)).toMatchObject({ state: "failed", reason: "rejected" });
    await sh(dir, "fetch", "-q");
    expect((await look(s)).remote).toMatchObject({ ahead: 1, behind: 1 });
    expect(await push(s)).toMatchObject({ state: "failed", reason: "rejected" });
    expect(await sh(bare, "log", "--format=%s", "work")).toBe("theirs\nmine\nfirst");
  });

  test.skipIf(windows)("no remote, a remote that is gone, the pre-push hook and the remote's own refusal", async () => {
    const alone = await repo("alone");
    await sh(alone, "checkout", "-q", "-b", "work");
    expect((await look(service(alone))).remote).toBeNull();
    await expect(push(service(alone))).rejects.toMatchObject({ status: 409, reason: "no-remote" });

    const { dir, bare } = await cloned("trouble");
    const s = service(dir);
    await writeFile(join(dir, "a.txt"), "two\n");
    await commit(s, "work");
    await hook(dir, "pre-push", "echo 'tests failed'; exit 1");
    const stopped = await push(s);
    expect(stopped).toMatchObject({ state: "failed", reason: "hook" });
    expect(stopped.output).toContain("tests failed");
    // Whatever its tests print: words of git's own are not taken from there.
    await hook(dir, "pre-push", "echo 'connect: Connection refused'; echo 'Permission denied [remote rejected] (no)' >&2; echo ' ! [rejected]'; exit 1");
    expect(await push(s)).toMatchObject({ state: "failed", reason: "hook" });
    await rm(join(dir, ".git", "hooks", "pre-push"));
    await writeFile(join(bare, "hooks", "pre-receive"), "#!/bin/sh\necho 'protected here' >&2\nexit 1\n");
    await chmod(join(bare, "hooks", "pre-receive"), 0o755);
    const refused = await push(s);
    expect(refused).toMatchObject({ state: "failed", reason: "refused", error: "pre-receive hook declined" });
    expect(refused.output).toContain("protected here");
    await rename(bare, `${bare}.away`);
    expect(await push(s)).toMatchObject({ state: "failed", reason: "unreachable" });
    expect((await look(s)).remote?.pushed).toBeNull();
  });

  test("the words of git, read; no credential of a remote's address is shown", () => {
    expect(pushFailure("fatal: could not read Username for 'https://github.com': terminal prompts disabled", true).reason).toBe("auth");
    expect(pushFailure("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", false).reason).toBe("auth");
    expect(pushFailure("fatal: unable to access 'https://x/': Could not resolve host: x", true).reason).toBe("unreachable");
    expect(pushFailure("fatal: something new", false)).toEqual({ reason: "error", error: "something new" });
    expect(commitFailure("error: gpg failed to sign the data", true).reason).toBe("signing");
    expect(commitFailure("fatal: Unable to create '/r/.git/index.lock': File exists.", true).reason).toBe("locked");
    expect(readable("To https://me:ghp_secret@github.com/o/r.git\r\n10%\r100%\n\x1b[1mdone\x1b[0m")).toBe("To https://github.com/o/r.git\n100%\ndone");
  });
});

test("the setting that shows signatures puts none into the words proposed or shown", async () => {
  const { dir } = await cloned("signatures");
  await sh(dir, "config", "log.showSignature", "true");
  await writeFile(join(dir, "a.txt"), "two\n");
  let prompt = "";
  const s = service(dir, { ask: async (p) => ((prompt = p), { ok: false, error: "no" }) as never });
  expect((await commit(s, "Add n")).commit?.subject).toBe("Add n");
  // A signature git cannot check still makes it print about it.
  const raw = (await sh(dir, "cat-file", "commit", "HEAD")).replace("\n\n", "\ngpgsig -----BEGIN SSH SIGNATURE-----\n bm90IG9uZQ==\n -----END SSH SIGNATURE-----\n\n");
  await writeFile(join(dir, ".git", "signed"), `${raw}\n`);
  await sh(dir, "update-ref", "HEAD", await sh(dir, "hash-object", "-t", "commit", "-w", ".git/signed"));
  expect(await sh(dir, "log", "-1", "--format=%s").catch(() => "")).not.toBe("Add n");
  expect((await look(s)).propose).toMatchObject({ commits: 1, title: "Add n", body: "" });
  await writeFile(join(dir, "a.txt"), "three\n");
  await s.draft(1, ["a.txt"]).catch(() => {});
  expect(prompt).toContain("Recent subjects:\n- Add n\n- first\n");
});

describe("pull request", () => {
  const URL = "https://github.com/o/r/pull/7";
  /** A stand-in `gh`: `view` answers what the test says, `create` prints the new address. */
  function standIn(view: () => { code: number; out: string; err: string }, create: { code: number; out: string; err: string } = { code: 0, out: URL, err: "" }) {
    const calls: string[][] = [];
    const gh: GhRunner = async (_cwd, args) => (calls.push(args), args[1] === "view" ? view() : create);
    return { gh, calls };
  }
  const none = () => ({ code: 1, out: "", err: 'no pull requests found for branch "work"' });
  const found = (state: string) => () => ({ code: 0, out: JSON.stringify({ number: 5, url: "https://github.com/o/r/pull/5", title: "T", state, isDraft: false, statusCheckRollup: [] }), err: "" });

  async function pushed(name: string, o: Partial<HandInOptions>) {
    const { dir } = await cloned(name);
    const s = service(dir, o);
    await writeFile(join(dir, "a.txt"), "two\n");
    await commit(s, "change a\n\nbecause");
    await push(s);
    return { dir, s };
  }
  const create = async (s: HandInService, o: Partial<{ base: string; title: string; body: string; draft: boolean }> = {}) => {
    const v = await look(s);
    return s.createPr(1, { branch: v.branch!, head: v.head, base: "main", title: "Change a", body: "because", draft: true, ...o });
  };

  test("created with its title, body, base and draft, then looked up so the tab shows it", async () => {
    const g = standIn(none);
    let refreshed = 0;
    const { dir, s } = await pushed("pr-new", { gh: g.gh, pr: { known: () => null, refresh: async () => void refreshed++ } });
    expect((await look(s)).propose).toEqual({ base: "main", bases: ["main"], commits: 1, title: "change a", body: "because" });
    const op = await create(s, { title: "--fill", body: "two\nlines" });
    expect(op).toMatchObject({ kind: "pr", state: "done", pr: { number: 7, url: URL, draft: true } });
    expect(g.calls[1]).toEqual(["pr", "create", "--head=work", "--base=main", "--title=--fill", "--body=two\nlines", "--draft"]);
    expect(refreshed).toBe(1);
    // Two commits: the session's title, and the commits listed.
    await writeFile(join(dir, "b.txt"), "two\n");
    await commit(s, "change b");
    expect((await look(s)).propose).toMatchObject({ commits: 2, title: "Tidy the letters", body: "- change a\n- change b" });
    await expect(create(s)).rejects.toMatchObject({ status: 409, reason: "not-pushed" });
  });

  test("one that is open already is shown, not made twice; a closed one does not stand in the way", async () => {
    const open = standIn(found("OPEN"));
    const { s, dir } = await pushed("pr-exists", { gh: open.gh });
    expect(await create(s)).toMatchObject({ state: "failed", reason: "exists", pr: { number: 5 } });
    expect(open.calls).toHaveLength(1);
    expect(await create(service(dir, { gh: standIn(found("CLOSED")).gh }))).toMatchObject({ state: "done", pr: { number: 7 } });
    const raced = standIn(none, { code: 1, out: "", err: `a pull request for branch "work" into branch "main" already exists:\n${URL}` });
    expect(await create(service(dir, { gh: raced.gh }))).toMatchObject({ state: "failed", reason: "exists", pr: { number: 7, url: URL } });
  });

  test("gh missing, signed out, no GitHub remote, no commits, a wrong base", async () => {
    const { dir } = await pushed("pr-trouble", {});
    const with_ = (gh: GhRunner) => create(service(dir, { gh }));
    expect(await with_(noGh)).toMatchObject({ state: "failed", reason: "gh-missing" });
    expect(await with_(standIn(() => ({ code: 4, out: "", err: "To get started with GitHub CLI, please run:  gh auth login" })).gh)).toMatchObject({ reason: "signed-out" });
    expect(await with_(standIn(() => ({ code: 1, out: "", err: "none of the git remotes configured for this repository point to a known GitHub host" })).gh)).toMatchObject({ reason: "no-github" });
    expect(await with_(standIn(none, { code: 1, out: "", err: "pull request create failed: GraphQL: No commits between main and work (createPullRequest)" }).gh)).toMatchObject({ reason: "no-commits" });
    expect(await with_(standIn(none, { code: 1, out: "", err: "pull request create failed: GraphQL: Base ref must be a branch (createPullRequest)" }).gh)).toMatchObject({ reason: "bad-base" });
    const s = service(dir, { gh: standIn(none).gh });
    for (const bad of [{ base: "work" }, { base: "-x" }, { base: "a b" }, { base: "" }]) await expect(create(s, bad)).rejects.toMatchObject({ status: 400, reason: "bad-base" });
    for (const bad of [{ title: " " }, { title: "a\nb" }]) await expect(create(s, bad)).rejects.toMatchObject({ status: 400 });
  });
});

describe("routes", () => {
  const PATHS = ["commit", "commit/draft", "push", "pr/create"];
  const setup = async (name: string) => {
    const dir = await repo(name);
    await writeFile(join(dir, "a.txt"), "two\n");
    const s = service(dir);
    // As src/index.ts: the operator's and a hub's token count as the owner's; an app's and a run's do not.
    const callerApp = async (req: Request) => {
      const t = req.headers.get("authorization")?.replace("Bearer ", "");
      return !t || ["operator", "hub", "device"].includes(t) ? null : t === "app" ? "notes" : "";
    };
    return { dir, s, routes: createDevelopHandInRoutes({ handin: s, callerApp, person: (r) => personsClient(r, { isDevice: (t) => t === "device" }) }) };
  };
  const request = (path: string, o: { token?: string; body?: unknown; id?: string } = {}) =>
    Object.assign(new Request(`http://x/api/develop/sessions/1/${path}`, { method: o.body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) }, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) }), { params: { id: o.id ?? "1" } });

  test("only the person writes: an app's, a run's, the operator's and a hub's token are refused, a paired device is not", async () => {
    const { s, routes, dir } = await setup("routes");
    const post = (path: string, token: string | undefined, body: unknown) => routes[`/api/develop/sessions/:id/${path}`]!.POST!(request(path, { ...(token ? { token } : {}), body }));
    for (const path of PATHS) for (const token of ["app", "run", "operator", "hub"]) expect((await post(path, token, {})).status).toBe(403);
    const read = routes["/api/develop/sessions/:id/handin"]!.GET!;
    expect((await read(request("handin", { token: "app" }))).status).toBe(403);
    expect((await read(request("handin", { id: "x" }))).status).toBe(400);
    expect((await read(request("handin", { id: "2" }))).status).toBe(404);
    const seen = (await (await read(request("handin", { token: "operator" }))).json()) as InGit & { ok: boolean };
    expect(seen).toMatchObject({ ok: true, git: true, branch: "main", files: [{ path: "a.txt" }] });

    for (const path of PATHS) expect((await post(path, undefined, {})).status).toBe(400);
    const bad = await post("push", undefined, { branch: seen.branch, head: seen.head });
    expect([bad.status, await bad.json()]).toEqual([409, { ok: false, error: "this repository has no remote to push to", reason: "no-remote" }]);
    const good = await post("commit", "device", { branch: seen.branch, head: seen.head, files: seen.files, message: "from the phone" });
    expect(await good.json()).toMatchObject({ ok: true, op: { state: "done", commit: { subject: "from the phone" } } });
    expect(await sh(dir, "log", "-1", "--format=%s")).toBe("from the phone");
    expect((await s.view(1)).op?.state).toBe("done");
  });

  test("over remote access a paired phone may, and nobody else", async () => {
    const { routes, dir } = await setup("remote");
    const door = new RemoteDoor({ host: "me.relay.example", port: 443, verifyDevice: (t) => (t === "device" ? ({ id: "d" } as never) : undefined), pairings: new PairingBook({} as never), terminal: () => false });
    const remote = remoteRoutes(routes, door, () => new Response(null, { status: 404 })).routes as unknown as typeof routes;
    const ask = (o: { cookie?: string; token?: string; method: "GET" | "POST"; path: string; body?: unknown }) => {
      const req = new Request(`https://me.relay.example/api/develop/sessions/1/${o.path}`, { method: o.method, headers: { host: "me.relay.example", origin: "https://me.relay.example", "content-type": "application/json", ...(o.cookie ? { cookie: `__Host-space_device=${o.cookie}` } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) }, ...(o.body ? { body: JSON.stringify(o.body) } : {}) });
      return remote[`/api/develop/sessions/:id/${o.path}`]![o.method]!(Object.assign(req, { params: { id: "1" } }));
    };
    const v = (await (await ask({ cookie: "device", method: "GET", path: "handin" })).json()) as InGit;
    const body = { branch: v.branch, head: v.head, files: v.files, message: "paired" };
    expect((await ask({ method: "POST", path: "commit", body })).status).toBe(401);
    expect((await ask({ token: "operator", method: "POST", path: "commit", body })).status).toBe(401);
    expect(await sh(dir, "log", "-1", "--format=%s")).toBe("first");
    expect(await (await ask({ cookie: "device", method: "POST", path: "commit", body })).json()).toMatchObject({ op: { state: "done" } });
  });
});
