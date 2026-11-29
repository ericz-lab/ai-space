import { expect, test } from "bun:test";
import { BUILTIN_ICONS, type AgentInfo, type AppInfo, type WidgetInfo } from "./api.ts";
import { hostPreview, PREVIEW_TILES } from "./host-preview.ts";

const app = (id: string, icon: string) => ({ id, name: id, title: id.toUpperCase(), icon }) as AppInfo;
const agent = { id: "notes/writer", title: "Writer", avatar: "✍️" } as AgentInfo;
const widget = (id: string, size: string, frame?: { w: number; h: number }) => ({ id, title: id, size, ...(frame ? { frame } : {}) }) as WidgetInfo;

test("each screen's tiles in order with their icons, and its widgets' frames", () => {
  const screens = [
    { id: "home", name: "", items: ["app:notes", "builtin:inbox", "agent:notes/writer", "widget:ledger/month", "app:gone", "nonsense"] },
    { id: "s1", name: "Work", items: ["widget:w2", "app:ledger"] },
  ];
  const p = hostPreview(screens, [app("notes", "/api/apps/notes/icon"), app("ledger", "📒")], [agent], BUILTIN_ICONS, [widget("ledger/month", "1x1"), widget("w2", "2x1", { w: 0.5, h: 220 })], (b) => `<${b}>`);
  expect(p[0]).toEqual({ name: "", tiles: [{ icon: "/api/apps/notes/icon", title: "NOTES" }, { icon: "/inbox.svg", title: "<inbox>" }, { icon: "✍️", title: "Writer" }], widgets: [{ w: expect.any(Number), h: 300, title: "ledger/month" }] });
  expect(p[0]!.widgets[0]!.w).toBeGreaterThan(0);
  expect(p[1]).toEqual({ name: "Work", tiles: [{ icon: "📒", title: "LEDGER" }], widgets: [{ w: 0.5, h: 220, title: "w2" }] });
});

test("a crowded screen is cut to what a preview can show", () => {
  const items = Array.from({ length: 40 }, () => "app:notes");
  expect(hostPreview([{ id: "home", name: "", items }], [app("notes", "x")], [], BUILTIN_ICONS, [], String)[0]!.tiles.length).toBe(PREVIEW_TILES);
});
