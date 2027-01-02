import { expect, test } from "bun:test";
import type { WidgetView } from "../panel/widgets.ts";
import type { PeerSnapshot } from "./client.ts";
import { dropSameLink, mergeWidgets } from "./merge.ts";

test("a peer's widget loses its actions, in blocks and in views; views and copy pass", () => {
  const w = {
    id: "todo/list", app: "todo", name: "list", title: "Todo", icon: "/api/apps/todo/icon", link: "", kind: "items", size: "1x1", refreshMs: 60_000,
    ok: true, items: [],
    blocks: [{ type: "status", label: "Milk", value: "today", copy: "milk", action: { id: "done:1", kind: "check", label: "Done" } }],
    views: [
      { id: "today", label: "Today", blocks: [{ type: "metric", label: "Open", value: 2, action: { id: "run", kind: "button", label: "Run" } }] },
      { id: "all", label: "All", blocks: [{ type: "metric", label: "All", value: 5, copy: "5" }] },
    ],
    actions: [{ id: "add", kind: "input", label: "Add" }],
  } as unknown as WidgetView;
  const failed = { ...w, ok: false, error: "down" } as unknown as WidgetView;
  const snap = { widgets: [w, failed] } as unknown as PeerSnapshot;
  const [out, err] = mergeWidgets("david", snap, new Set(), false);
  expect(out).toMatchObject({ id: "david/todo/list", peer: "david", icon: "/api/peers/david/apps/todo/icon" });
  if (!out?.ok) throw new Error("not ok");
  expect(out).not.toHaveProperty("actions");
  expect(out.blocks).toEqual([{ type: "status", label: "Milk", value: "today", copy: "milk" }]);
  expect(out.views).toEqual([
    { id: "today", label: "Today", blocks: [{ type: "metric", label: "Open", value: 2 }] },
    { id: "all", label: "All", blocks: [{ type: "metric", label: "All", value: 5, copy: "5" }] },
  ]);
  expect(err).toMatchObject({ ok: false, error: "down" });
  // The snapshot itself is not changed.
  expect((w as { actions?: unknown }).actions).toBeDefined();
});

test("a peer's made widget names the peer's places, and two of one conversation both stay", () => {
  const made = (id: string) => ({
    id: `space/made-${id}`, app: "space", name: `made-${id}`, title: id, icon: "x", link: "/#/talk/c%201", conversation: "c 1", kind: "items", size: "1x1", refreshMs: 60_000, ok: true,
    items: [{ text: "a", url: "/#/app/notes", time: "" }, { text: "b", url: "/#/inbox", time: "" }, { text: "c", url: "https://example.com/", time: "" }],
    blocks: [
      { type: "status", label: "Milk", value: "today", url: "/#/talk/c%201", action: { id: "milk", kind: "check", label: "Done", done: true } },
      { type: "metric", label: "x", value: 1, url: "/#/dashboard/home" },
      { type: "tanks", label: "t", tanks: [{ label: "a", value: 1, max: 2, url: "/#/app/notes" }, { label: "b", value: 1, max: 2 }] },
    ],
  }) as unknown as WidgetView;
  const list = mergeWidgets("mac", { widgets: [made("a1"), made("b2")] } as unknown as PeerSnapshot, new Set(), false);
  const [w] = list;
  if (!w?.ok) throw new Error("not ok");
  expect(w).toMatchObject({ id: "mac/space/made-a1", peer: "mac", link: "/#/talk/mac%2Fc%201", conversation: "mac/c 1" });
  expect(w.items.map((i) => i.url)).toEqual(["/#/app/mac%2Fnotes", "", "https://example.com/"]);
  expect(w.blocks as unknown).toEqual([
    { type: "status", label: "Milk", value: "today", url: "/#/talk/mac%2Fc%201" },
    { type: "metric", label: "x", value: 1 },
    { type: "tanks", label: "t", tanks: [{ label: "a", value: 1, max: 2, url: "/#/app/mac%2Fnotes" }, { label: "b", value: 1, max: 2 }] },
  ]);
  expect(dropSameLink([], list)).toHaveLength(2);
});
