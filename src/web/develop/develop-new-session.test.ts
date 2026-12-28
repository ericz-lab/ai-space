import { describe, expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ModelChoice } from "../api.ts";
import type { ProjectView } from "./develop-api.ts";
import { DEFAULT_CHOICE, LAST_PROJECT_KEY, LAST_SESSION_KEY, choiceBody, choiceKey, decodeChoice, encodeChoice, fitChoice, modelGroups, reopenSession, runtimeOf, startProject, storedId } from "./develop-new-session.ts";
import { NewSession, NewSessionStart } from "./DevelopSidebar.tsx";
import { LangContext } from "../i18n.ts";

const models: ModelChoice[] = [
  { value: "claude/advanced", runtime: "claude", tier: "advanced", model: "opus" },
  { value: "claude/junior", runtime: "claude", tier: "junior", model: "haiku" },
  { value: "codex/advanced", runtime: "codex", tier: "advanced", model: "gpt-5.5" },
  { value: "codex/basic", runtime: "codex", tier: "basic", model: "gpt-mini", unavailable: "signed-out" },
];
const runtimes = { claude: { kind: "claude-code", plan: true, effort: true, steer: true, fork: true, compact: true, aside: true }, codex: { kind: "codex", plan: false, effort: false, steer: true, fork: true, compact: true, aside: true } };

describe("the new-session dialog's choice", () => {
  test("the composer's defaults; the last choice read back against what is offered now", () => {
    expect(decodeChoice(null, models)).toEqual(DEFAULT_CHOICE);
    expect(DEFAULT_CHOICE).toEqual({ where: "checkout", model: null, effort: null, permission: "ask" });
    const kept = encodeChoice({ where: "worktree", model: "codex/advanced", effort: "high", permission: "edit" });
    expect(decodeChoice(kept, models)).toEqual({ where: "worktree", model: "codex/advanced", effort: "high", permission: "edit" });
    // A model no longer offered, an unknown where, effort or permission, or a broken entry: their defaults.
    expect(decodeChoice('{"where":"cloud","model":"gone/model","effort":"huge","permission":"edit"}', models)).toEqual({ where: "checkout", model: null, effort: null, permission: "edit" });
    // A choice kept before where was remembered: the checkout, the rest as kept.
    expect(decodeChoice('{"model":"claude/junior","effort":null,"permission":"full"}', models)).toEqual({ where: "checkout", model: "claude/junior", effort: null, permission: "full" });
    expect(decodeChoice('{"permission":"root","model":7}', models)).toEqual(DEFAULT_CHOICE);
    expect(decodeChoice("{not json", models)).toEqual(DEFAULT_CHOICE);
    expect(choiceKey(12)).toBe("develop.newSession.12");
  });

  test("the runtime a choice runs on, and what is sent for it", () => {
    expect(runtimeOf(null, models, "claude")).toBe("claude");
    expect(runtimeOf("codex/advanced", models, "claude")).toBe("codex");
    expect(runtimeOf("deepseek/advanced", models, "claude")).toBe("deepseek");
    // Codex takes no effort and has no plan here: effort dropped, plan back to Ask; Claude keeps both.
    const c = { where: "worktree" as const, model: "codex/advanced", effort: "high", permission: "plan" as const };
    expect(fitChoice(c, runtimes.codex)).toEqual({ where: "worktree", model: "codex/advanced", effort: null, permission: "ask" });
    expect(fitChoice(c, runtimes.claude)).toEqual(c);
    expect(fitChoice(c, undefined)).toEqual(c);
    expect(choiceBody(DEFAULT_CHOICE)).toEqual({});
    expect(choiceBody({ where: "worktree", model: "claude/junior", effort: "low", permission: "full" })).toEqual({ model: "claude/junior", effort: "low", permission: "full" });
    expect(modelGroups(models).map((g) => [g.runtime, g.models.length])).toEqual([["claude", 2], ["codex", 2]]);
  });
});

const proj = (id: number, name: string, missing = false): ProjectView => ({ id, path: `/code/${name}`, name, pinned: false, createdAt: "2026-12-09T10:00:00Z", missing, sessions: 0, lastUsedAt: "2026-12-09T10:00:00Z" });

describe("which project New session starts in, and which session the page reopens", () => {
  const shop = proj(3, "shop");
  const blog = proj(5, "blog");
  const gone = proj(7, "gone", true);
  const sessions = [
    { id: 10, projectId: 3, lastActiveAt: "2026-12-08T10:00:00Z" },
    { id: 11, projectId: 5, lastActiveAt: "2026-12-09T09:00:00Z" },
    { id: 12, projectId: 7, lastActiveAt: "2026-12-09T11:00:00Z" },
  ];

  test("the kept project while listed and there; else the last active session's; else the first there", () => {
    expect(startProject([shop, blog, gone], sessions, 3)).toBe(shop);
    // Forgotten or its folder gone: the project the person worked in last, skipping a gone one.
    expect(startProject([shop, blog, gone], sessions, 99)).toBe(blog);
    expect(startProject([shop, blog, gone], sessions, 7)).toBe(blog);
    expect(startProject([gone, shop], [], null)).toBe(shop);
    expect(startProject([gone], [], 7)).toBeNull();
    expect(startProject([], [], null)).toBeNull();
  });

  test("the session open last, while the list has it", () => {
    expect(reopenSession(sessions, 11)).toBe(11);
    expect(reopenSession(sessions, 40)).toBeNull();
    expect(reopenSession(sessions, null)).toBeNull();
  });

  test("kept ids read back, anything else nothing", () => {
    expect([storedId("12"), storedId(null), storedId(""), storedId("0"), storedId("-3"), storedId("1.5"), storedId("abc")]).toEqual([12, null, null, null, null, null, null]);
    expect([LAST_PROJECT_KEY, LAST_SESSION_KEY]).toEqual(["develop.lastProject", "develop.lastSession"]);
  });

  test("the start row: New session, the project a chooser of the projects there", () => {
    const html = renderToStaticMarkup(h(LangContext.Provider, { value: "en" }, h(NewSessionStart, { projects: [shop, blog, gone], start: blog, onPick: () => {}, onNew: () => {} })));
    expect(html).toContain('aria-label="New session in blog"');
    expect(html).toContain('title="/code/blog" aria-label="Project for a new session"');
    expect(html).toContain('<option value="5" selected="">blog</option>');
    expect(html).not.toContain(">gone<");
    expect(renderToStaticMarkup(h(LangContext.Provider, { value: "zh" }, h(NewSessionStart, { projects: [shop], start: shop, onPick: () => {}, onNew: () => {} })))).toContain("新会话的项目");
    // No project to start in: nothing drawn.
    expect(renderToStaticMarkup(h(LangContext.Provider, { value: "en" }, h(NewSessionStart, { projects: [gone], start: null, onPick: () => {}, onNew: () => {} })))).toBe("");
  });
});

describe("the dialog", () => {
  const project = proj(3, "shop");
  const render = (lang: "en" | "zh", rt = runtimes) => renderToStaticMarkup(h(LangContext.Provider, { value: lang }, h(NewSession, { project, models, defaultModel: "claude", runtimes: rt, onMade: () => {}, onCancel: () => {} })));

  test("project, checkout or worktree, then the model; effort and permission under More, collapsed", () => {
    const html = render("en");
    expect(html.indexOf("Where the session works")).toBeLessThan(html.indexOf('for="develop-ns-model"'));
    expect(html).toContain('<option value="" selected="">Default · claude</option>');
    expect(html).toContain('<optgroup label="codex"><option value="codex/advanced">gpt-5.5 · Advanced</option>');
    // An unavailable model is shown, not chosen, with why, as in the composer's menu.
    expect(html).toMatch(/<option value="codex\/basic" disabled="">gpt-mini · Basic · [^<]+<\/option>/);
    expect(html).toContain('<details class="develop-ns-more"><summary>More');
    expect(html).not.toContain("<details class=\"develop-ns-more\" open");
    expect(html).toContain('id="develop-ns-effort"');
    expect(html).toContain('<option value="ask" selected="">Ask</option>');
    expect(render("zh")).toContain("默认 · claude");
  });

  test("a runtime without effort or plan: effort says so, plan is offered disabled with why", () => {
    const html = renderToStaticMarkup(h(LangContext.Provider, { value: "en" }, h(NewSession, { project, models, defaultModel: "codex", runtimes, onMade: () => {}, onCancel: () => {} })));
    expect(html).not.toContain('id="develop-ns-effort"');
    expect(html).toContain("This model&#x27;s runtime takes no effort setting.");
    expect(html).toContain('<option value="plan" disabled="">Plan · this runtime has no plan mode</option>');
  });
});

describe("the dialog remembers where", () => {
  test("the project's last where, model and permission preselected", () => {
    const kept = new Map([[choiceKey(3), encodeChoice({ where: "worktree", model: "claude/junior", effort: null, permission: "edit" })]]);
    const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v) } });
    try {
      const html = renderToStaticMarkup(h(LangContext.Provider, { value: "en" }, h(NewSession, { project: proj(3, "shop"), models, defaultModel: "claude", runtimes, onMade: () => {}, onCancel: () => {} })));
      expect(html).toMatch(/<input type="radio" name="develop-mode" checked=""\/> <span><b>New worktree/);
      expect(html).toContain('id="develop-branch"');
      expect(html).toContain('<option value="claude/junior" selected="">');
      expect(html).toContain('<option value="edit" selected="">');
      // Another project keeps its own: the checkout by default.
      const other = renderToStaticMarkup(h(LangContext.Provider, { value: "en" }, h(NewSession, { project: proj(4, "blog"), models, defaultModel: "claude", runtimes, onMade: () => {}, onCancel: () => {} })));
      expect(other).toMatch(/<input type="radio" name="develop-mode" checked=""\/> <span><b>The checkout/);
      expect(other).not.toContain('id="develop-branch"');
    } finally {
      if (had) Object.defineProperty(globalThis, "localStorage", had);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});
