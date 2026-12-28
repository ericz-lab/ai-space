import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { AssistantChoices } from "./store.ts";

test("the model picked on each machine is kept beside the others', and an earlier version's pick counts", () => {
  const db = new Database(":memory:");
  const choices = new AssistantChoices(db);
  choices.set("space", "developer", { machine: "", model: "claude/basic" });
  choices.set("space", "developer", { machine: "david", model: "codex/basic" });
  choices.set("space", "assistant", { machine: "david", model: "codex/advanced" });
  expect(choices.models("space", "developer")).toEqual({ "": "claude/basic", david: "codex/basic" });
  // The default chosen on one machine leaves the other's.
  choices.set("space", "developer", { machine: "david", model: "" });
  expect(choices.models("space", "developer")).toEqual({ "": "claude/basic" });
  db.exec("DROP TABLE assistant_models");
  expect(new AssistantChoices(db).models("space", "assistant")).toEqual({ david: "codex/advanced" });
});

test("a pick is kept per app agent, replaced by the next, and removed by an empty one", () => {
  const db = new Database(":memory:");
  const choices = new AssistantChoices(db);
  expect(choices.get("board", "analyst")).toBeUndefined();
  expect(choices.set("board", "analyst", { machine: "david", model: "codex/basic" }, 10)).toEqual({ machine: "david", model: "codex/basic", updatedAt: 10 });
  choices.set("board", "writer", { machine: "", model: "claude/advanced" }, 11);
  expect(choices.get("board", "analyst")).toEqual({ machine: "david", model: "codex/basic", updatedAt: 10 });
  choices.set("board", "analyst", { machine: "", model: "claude/basic" }, 12);
  expect(choices.get("board", "analyst")).toEqual({ machine: "", model: "claude/basic", updatedAt: 12 });
  // A machine with its default model is a pick; this machine with its default is none.
  choices.set("board", "analyst", { machine: "david", model: "" }, 13);
  expect(choices.get("board", "analyst")).toEqual({ machine: "david", model: "", updatedAt: 13 });
  expect(choices.set("board", "analyst", { machine: "", model: "" })).toBeUndefined();
  expect(choices.get("board", "analyst")).toBeUndefined();
  expect(choices.get("board", "writer")?.model).toBe("claude/advanced");
  // The table survives a second open of the same database.
  expect(new AssistantChoices(db).get("board", "writer")?.updatedAt).toBe(11);
});
