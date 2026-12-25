import { expect, test } from "bun:test";
import { decodeValue } from "../../space/decode.ts";
import { conversationList, dashboardList, dashboardMade } from "./shell-data.ts";
import { talk } from "./test-lists.ts";

test("one row this shell cannot read does not empty the rail", () => {
  const raw = { ok: true, conversations: [talk("a"), { ...talk("b"), state: "dreaming" }, null, talk("c")], machines: [{ name: "david", online: false, heardAt: 4 }, { name: 3 }] };
  const d = decodeValue(raw, conversationList, "test");
  expect(d.conversations.map((c) => c.id)).toEqual(["a", "c"]);
  expect(d.machines).toEqual([{ name: "david", online: false, heardAt: 4 }]);
});

test("an Orders group stays marked as one", () => {
  const d = decodeValue({ ok: true, conversations: [{ ...talk("g"), group: true }, talk("a")], machines: [] }, conversationList, "test");
  expect(d.conversations.map((c) => "group" in c)).toEqual([true, false]);
});

test("dashboards come with the rail's refs, and a new one from its answer", () => {
  const today = { id: "today", title: "Today", items: [{ id: "i1", ref: "app:todo", w: 2, h: 1 }], createdAt: 1, updatedAt: 2 };
  expect(decodeValue({ ok: true, dashboards: [today, { id: "bad" }], rail: ["app:todo", 7] }, dashboardList, "test")).toEqual({ dashboards: [today], rail: ["app:todo"] });
  expect(decodeValue({ ok: true, dashboard: today }, dashboardMade, "test")).toEqual(today);
});
