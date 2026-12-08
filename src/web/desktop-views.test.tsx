import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DesktopToolbar } from "./DesktopViews.tsx";
import type { PlayerInfo } from "./desktop-player.ts";
import { DEFAULT_PREFS, offersLock } from "./desktop-rules.ts";

const bar = (info: PlayerInfo, reconnecting = false, canLock = true) =>
  renderToStaticMarkup(
    <DesktopToolbar name="m" info={info} prefs={DEFAULT_PREFS} onPrefs={() => {}} offerMeta={false} menu={null} setMenu={() => {}} away={false} fullscreen={false} reconnecting={reconnecting} canLock={canLock} onQuality={() => {}} onMode={() => {}} onCombo={() => {}} onPaste={() => {}} onLock={() => {}} onFullscreen={() => {}} onDisconnect={() => {}} />,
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
