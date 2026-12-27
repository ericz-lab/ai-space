import { describe, expect, test } from "bun:test";
import { SPACE_APP } from "../space-app.ts";
import { builtinAvatar } from "./builtin-avatars.ts";
import { ASSISTANT_AGENT, ASSISTANT_NAME, BUILTIN_MEMORY, DEVELOPER_AGENT, DEVELOPER_NAME, DIRECTOR_AGENT, DIRECTOR_NAME, ENGINEER_AGENT, ENGINEER_NAME, FIXER_AGENT, FIXER_NAME, PAGE_EDITOR_AGENT, PAGE_EDITOR_NAME, builtinAgentViews } from "./builtin.ts";

// These values are stored in space.db rows on every Space (runs, sessions, team members, topics,
// delegations) and named by clients and API responses: a change here is a migration, not a rename.
describe("the built-in identities", () => {
  test("the reserved app name", () => {
    expect(SPACE_APP).toBe("space");
  });

  test("each agent's name and full id", () => {
    expect([ASSISTANT_NAME, ASSISTANT_AGENT]).toEqual(["assistant", "space/assistant"]);
    expect([DIRECTOR_NAME, DIRECTOR_AGENT]).toEqual(["director", "space/director"]);
    expect([ENGINEER_NAME, ENGINEER_AGENT]).toEqual(["engineer", "space/engineer"]);
    expect([FIXER_NAME, FIXER_AGENT]).toEqual(["ui-fixer", "space/ui-fixer"]);
    expect([PAGE_EDITOR_NAME, PAGE_EDITOR_AGENT]).toEqual(["page-editor", "space/page-editor"]);
    expect([DEVELOPER_NAME, DEVELOPER_AGENT]).toEqual(["developer", "space/developer"]);
  });

  test("the views list them in order, each id its app and name", () => {
    const views = builtinAgentViews();
    expect(views.map((v) => v.id)).toEqual(["space/assistant", "space/director", "space/engineer", "space/ui-fixer", "space/page-editor", "space/developer", "space/operator", "space/platform-engineer"]);
    for (const v of views) expect(v.id).toBe(`${v.app}/${v.name}`);
  });

  test("each has a picture of its own, and the panel's file is Space Assistant's", async () => {
    const pictures = builtinAgentViews().map((v) => builtinAvatar(v.name));
    expect(pictures.every(Boolean)).toBe(true);
    expect(new Set(pictures).size).toBe(pictures.length);
    expect(builtinAvatar("librarian")).toBeUndefined();
    expect(await Bun.file(new URL("../../web/public/assistant.svg", import.meta.url)).text()).toBe(builtinAvatar(ASSISTANT_NAME)!);
  });

  test("the memory policy is keyed by name", () => {
    expect(BUILTIN_MEMORY).toEqual({ assistant: "shared", director: "shared", engineer: "none", "ui-fixer": "none", "page-editor": "none", developer: "none", operator: "none", "platform-engineer": "none" });
  });
});
