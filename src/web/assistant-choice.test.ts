import { expect, test } from "bun:test";
import { forgetLegacy, legacyPick, pickFor } from "./assistant-choice.ts";
import { storedIn } from "./storage.ts";

const memory = () => {
  const m = new Map<string, string>();
  return { map: m, kv: storedIn(() => ({ getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) })) };
};
const local = { id: "board/analyst", app: "board", name: "analyst" };
const david = { id: "david/board/analyst", app: "board", name: "analyst", peer: "david" };

test("the Space's pick applies on the machine it was made on; before it is read, the browser's", () => {
  const { map, kv } = memory();
  map.set("chat-base-model:board/analyst", "claude/basic");
  expect(pickFor({}, local, kv)).toBe("claude/basic");
  expect(pickFor({ "board/analyst": null }, local, kv)).toBe("");
  const picks = { "board/analyst": { machine: "david", model: "codex/advanced" } };
  expect(pickFor(picks, david, kv)).toBe("codex/advanced");
  expect(pickFor(picks, local, kv)).toBe("");
});

test("the browser's earlier pick is moved once: the shown machine's first, then the keys go", () => {
  const { map, kv } = memory();
  expect(legacyPick([local, david], local, kv)).toBeUndefined();
  map.set("chat-base-model:david/board/analyst", "codex/basic");
  expect(legacyPick([local, david], local, kv)).toEqual({ machine: "david", model: "codex/basic" });
  map.set("chat-base-model:board/analyst", "claude/junior");
  expect(legacyPick([local, david], local, kv)).toEqual({ machine: "", model: "claude/junior" });
  expect(legacyPick([local, david], david, kv)).toEqual({ machine: "david", model: "codex/basic" });
  map.set("chat-perm", "acceptEdits");
  forgetLegacy([local, david], kv);
  expect([...map.keys()]).toEqual(["chat-perm"]);
});
