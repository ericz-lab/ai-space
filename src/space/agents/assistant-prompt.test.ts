import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_RULE } from "../browser/prompt.ts";
import type { RouteRequest } from "../http.ts";
import { loadManifest } from "../manifest/manifest.ts";
import { LayoutStore } from "../panel/layout.ts";
import { AppRegistry } from "../panel/registry.ts";
import { RuntimeRegistry } from "../runtimes/registry.ts";
import { removeTemp } from "../testing.ts";
import { type Workspace, workspacePaths } from "../workspace.ts";
import { createAgentRoutes } from "./api.ts";
import { spaceAgentPrompt } from "./assistant-prompt.ts";
import { RunTokens } from "./run-tokens.ts";
import { RunRegistry } from "./runs.ts";
import { SessionStore } from "./sessions.ts";

test("Space Assistant is told to publish finished work to W-Pages, by a skill file that exists", async () => {
  const skills = join(import.meta.dir, "..", "..", "..", "skills");
  const prompt = spaceAgentPrompt({ home: "/ws" } as Workspace, skills);
  expect(prompt).not.toContain("space browser");
  const file = join(skills, "publish-page", "SKILL.md");
  expect(prompt).toContain(file);
  expect(await Bun.file(file).exists()).toBe(true);
  expect(prompt).toContain("`space pages publish`");
  // What stays out of it: an answer, and a format or a place the person names.
  expect(prompt).toContain("Not for an answer that fits in the conversation, nor when the person names a file format");
});

test("where there is a browser, it is told to hand sign-ins and checks to the person", () => {
  const prompt = spaceAgentPrompt({ home: "/ws" } as Workspace, undefined, true);
  expect(prompt).toContain("`space browser open URL");
  expect(prompt).toContain("never fill or solve it: `space browser ask ID");
});

test("where there is a browser, every agent a person talks to is told of it once, the Developer too", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "space-browser-rule-")));
  const db = new Database(":memory:");
  try {
    const registry = new AppRegistry();
    const dir = join(workspacePaths(home).apps, "notes");
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "space.yaml"), "name: notes\ntitle: Notes\nagents:\n  - { name: librarian }\n");
    await registry.set(await loadManifest(dir));
    const runtimes = new RuntimeRegistry({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin: ["true"], chatArgs: [] }] });
    let prompt = "";
    runtimes.get("claude")!.chat = (turn, cb) => {
      prompt = turn.systemPrompt ?? "";
      queueMicrotask(() => cb.onFinish(null));
      return { kill: () => {} };
    };
    const runs = new RunRegistry(db);
    const place = { ok: true as const, cwd: home, sid: null };
    const told = async (agent: string, browser: boolean, body: object = {}) => {
      const routes = createAgentRoutes({ ws: workspacePaths(home), registry, layout: new LayoutStore(db), sessions: new SessionStore(db), runtimes, runs, runTokens: new RunTokens(runs), browser, develop: { turn: async () => place, place: async () => place, started: () => {}, sessionStarted: () => {} } });
      const [app = "", name = ""] = agent.split("/");
      const req = Object.assign(new Request(`http://space/api/agents/${agent}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "sign in to X", interactive: true, ...body }) }), { params: { app, agent: name } });
      prompt = "";
      const r = await (routes["/api/agents/:app/:agent/chat"] as { POST: (r: RouteRequest) => Promise<Response> }).POST(req as unknown as RouteRequest);
      expect([agent, r.status]).toEqual([agent, 200]);
      await r.text();
      return prompt.split(BROWSER_RULE).length - 1;
    };
    const develop = { develop: 1 };
    expect(await told("space/developer", true, develop)).toBe(1);
    expect(prompt).not.toContain("keep to that one");
    expect(await told("space/assistant", true)).toBe(1);
    expect(await told("space/engineer", true)).toBe(1);
    expect(await told("notes/librarian", true)).toBe(1);
    expect(prompt).toContain("Where your instructions above name another browser, keep to that one.");
    expect(await told("space/ui-fixer", true)).toBe(0);
    expect(await told("space/developer", false, develop)).toBe(0);
    expect(await told("notes/librarian", false)).toBe(0);
  } finally {
    db.close();
    await removeTemp(home);
  }
});
