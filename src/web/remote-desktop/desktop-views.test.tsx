import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DesktopToolbar, type MenuName, type SubMenu } from "./DesktopViews.tsx";
import type { PlayerInfo } from "./desktop-player.ts";
import { DEFAULT_PREFS, offersLock } from "./desktop-rules.ts";

const bar = (info: PlayerInfo, reconnecting = false, canLock = true, o: { menu?: MenuName; sub?: SubMenu; kinds?: ("displays" | "windows")[] } = {}) =>
  renderToStaticMarkup(
    <DesktopToolbar
      name="m"
      info={info}
      prefs={DEFAULT_PREFS}
      onPrefs={() => {}}
      sourceKinds={o.kinds ?? []}
      program="AI Space Screen"
      offerMeta={false}
      menu={o.menu ?? null}
      setMenu={() => {}}
      away={false}
      fullscreen={false}
      reconnecting={reconnecting}
      canLock={canLock}
      initialSub={o.sub}
      onQuality={() => {}}
      onMode={() => {}}
      onSources={() => {}}
      onSource={() => {}}
      onCombo={() => {}}
      onPaste={() => {}}
      onLock={() => {}}
      onFullscreen={() => {}}
      onDisconnect={() => {}}
    />,
  );

test("the toolbar claims no view-only host between the socket's open and the host's ready", () => {
  // A reconnect keeps the toolbar while the new socket is open but the host has not said ready yet.
  const waiting = bar({ state: "open", modes: [], input: false }, true);
  expect(waiting).not.toContain("This machine allows watching only");
  expect(waiting).not.toContain('aria-pressed="true"');
  // Once ready says no input, it does.
  expect(bar({ state: "open", mode: "video", modes: ["video"], input: false })).toContain("This machine allows watching only");
  const ready = bar({ state: "open", mode: "video", modes: ["video"], input: true });
  expect(ready).not.toContain("This machine allows watching only");
  expect(ready).toContain("Lock and disconnect");
});

test("lock and disconnect is offered only where the host can lock its screen", () => {
  const ready: PlayerInfo = { state: "open", mode: "video", modes: ["video"], input: true };
  expect(bar(ready, false, true)).toContain("Lock and disconnect");
  expect(bar(ready, false, false)).not.toContain("Lock and disconnect");
  expect(offersLock({ lockable: true, platform: "darwin" })).toBe(true);
  expect(offersLock({ lockable: false, platform: "linux" })).toBe(false);
  // An older host without the field: Linux is the one system whose lock worked.
  expect(offersLock({ platform: "linux" })).toBe(true);
  expect(offersLock({ platform: "darwin" })).toBe(false);
  expect(offersLock(undefined)).toBe(false);
});

test("the Display menu's Source group: only where the host offers sources, the current one checked", () => {
  const sources: PlayerInfo["sources"] = {
    type: "sources",
    displays: [
      { id: 1, name: "Built-in Retina Display", width: 1512, height: 982, pixelWidth: 3024, pixelHeight: 1964, main: true },
      { id: 2, name: "Studio Display", width: 2560, height: 1440, pixelWidth: 5120, pixelHeight: 2880, main: false },
    ],
    windows: [
      { id: 7, app: "Safari", title: "", width: 900, height: 700, onScreen: false },
      { id: 9, app: "Notes", title: "Shopping list", width: 800, height: 600, onScreen: true },
    ],
  };
  const info: PlayerInfo = { state: "open", mode: "video", modes: ["video"], input: true, source: { display: 2 }, sources };
  expect(bar(info, false, false, { menu: "display" })).not.toContain("Source");
  const menu = bar(info, false, false, { menu: "display", kinds: ["displays", "windows"] });
  expect(menu).toContain("Source");
  expect(menu).toContain("3024×1964 · Main");
  expect(menu).toMatch(/aria-checked="true"[^>]*>(?:(?!<button).)*Studio Display/);
  expect(menu).toContain("Windows…");
  // Displays only: no way into the windows.
  expect(bar(info, false, false, { menu: "display", kinds: ["displays"] })).not.toContain("Windows…");
  // The windows: on screen first, an untitled one said so.
  const list = bar(info, false, false, { menu: "display", sub: "windows", kinds: ["displays", "windows"] });
  expect(list.indexOf("Notes")).toBeLessThan(list.indexOf("Safari"));
  expect(list).toContain("Untitled");
  // Without Screen Recording the list is empty and says which program needs it.
  const need = bar({ ...info, sources: { ...sources, windows: [], windowsNeed: "screen" } }, false, false, { menu: "display", sub: "windows", kinds: ["displays", "windows"] });
  expect(need).toContain("Listing windows needs Screen Recording for AI Space Screen on that Mac.");
});
