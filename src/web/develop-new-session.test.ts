import { describe, expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ModelChoice } from "./api.ts";
import type { ProjectView } from "./develop-api.ts";
import { DEFAULT_CHOICE, choiceBody, choiceKey, decodeChoice, encodeChoice, fitChoice, modelGroups, runtimeOf } from "./develop-new-session.ts";
import { NewSession } from "./DevelopSidebar.tsx";
import { LangContext } from "./i18n.ts";

const models: ModelChoice[] = [
  { value: "claude/advanced", runtime: "claude", tier: "advanced", model: "opus" },
  { value: "claude/junior", runtime: "claude", tier: "junior", model: "haiku" },
  { value: "codex/advanced", runtime: "codex", tier: "advanced", model: "gpt-5.5" },
  { value: "codex/basic", runtime: "codex", tier: "basic", model: "gpt-mini", unavailable: "signed-out" },
];
const runtimes = { claude: { kind: "claude-code", plan: true, effort: true, steer: true, fork: true }, codex: { kind: "codex", plan: false, effort: false, steer: true, fork: true } };

describe("the new-session dialog's choice", () => {
  test("the composer's defaults; the last choice read back against what is offered now", () => {
    expect(decodeChoice(null, models)).toEqual(DEFAULT_CHOICE);
    expect(DEFAULT_CHOICE).toEqual({ model: null, effort: null, permission: "ask" });
    const kept = encodeChoice({ model: "codex/advanced", effort: "high", permission: "edit" });
    expect(decodeChoice(kept, models)).toEqual({ model: "codex/advanced", effort: "high", permission: "edit" });
    // A model no longer offered, an unknown effort or permission, or a broken entry: their defaults.
    expect(decodeChoice(encodeChoice({ model: "gone/model", effort: "huge", permission: "edit" }), models)).toEqual({ model: null, effort: null, permission: "edit" });
    expect(decodeChoice('{"permission":"root","model":7}', models)).toEqual(DEFAULT_CHOICE);
    expect(decodeChoice("{not json", models)).toEqual(DEFAULT_CHOICE);
    expect(choiceKey(12)).toBe("develop.newSession.12");
  });

  test("the runtime a choice runs on, and what is sent for it", () => {
    expect(runtimeOf(null, models, "claude")).toBe("claude");
    expect(runtimeOf("codex/advanced", models, "claude")).toBe("codex");
    expect(runtimeOf("deepseek/advanced", models, "claude")).toBe("deepseek");
    // Codex takes no effort and has no plan here: effort dropped, plan back to Ask; Claude keeps both.
    const c = { model: "codex/advanced", effort: "high", permission: "plan" as const };
    expect(fitChoice(c, runtimes.codex)).toEqual({ model: "codex/advanced", effort: null, permission: "ask" });
    expect(fitChoice(c, runtimes.claude)).toEqual(c);
    expect(fitChoice(c, undefined)).toEqual(c);
    expect(choiceBody(DEFAULT_CHOICE)).toEqual({});
    expect(choiceBody({ model: "claude/junior", effort: "low", permission: "full" })).toEqual({ model: "claude/junior", effort: "low", permission: "full" });
    expect(modelGroups(models).map((g) => [g.runtime, g.models.length])).toEqual([["claude", 2], ["codex", 2]]);
  });
});

describe("the dialog", () => {
  const project: ProjectView = { id: 3, path: "/code/shop", name: "shop", pinned: false, createdAt: "2026-12-09T10:00:00Z", missing: false, sessions: 0 };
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
