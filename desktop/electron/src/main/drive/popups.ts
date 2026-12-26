/**
 * The `popups` flow (`--drive=popups`, dev/screenshots.ts): an app's own windows, from its page inside the shell and
 * from a tab of its own. Present (a link with target=_blank on the app's origin) opens a window of the client with its
 * opener; the presenter's Audience window answers its message; a link to another site goes to the browser; a script's
 * window.open without a click opens nothing; fullscreen covers the window; closing the tab closes its windows.
 */
import { BrowserWindow, type WebContents } from "electron";
import { origin, sameOrigin } from "../../core/url.ts";
import type { Space } from "../spaces.ts";
import { cdpClick, type DriveDeps, type Found, shellOf, sleep, within } from "./helpers.ts";

export async function drivePopups(d: DriveDeps, sp: Space): Promise<Found> {
  const { hub, views, sentToBrowser } = d;
  const { until, app, ownTab, tabOf, clickIn, hash } = shellOf(d, sp);
  const conn = sp.conn.id;
  const win = d.win()!;
  const out: string[] = [];
  let ok = true;
  const check = (what: string, fine: boolean, detail: string) => {
    ok &&= fine;
    out.push(`${what} ${fine ? "ok" : "FAILED"} (${detail})`);
  };
  const said = async (w: WebContents, code: string) => String(await within(w.executeJavaScript(code), 6000));
  const OPENER = "document.getElementById('by')?.textContent";

  // ---- inside the shell: the same links from the app's frame
  const others = new Set(BrowserWindow.getAllWindows());
  const made = () => BrowserWindow.getAllWindows().filter((w) => !others.has(w));
  const slides = await app("slides", "#present");
  if (!slides) return { ok: false, detail: "no slides app" };
  await within(slides.executeJavaScript("void window.open('present')"), 2000);
  await sleep(800);
  check("in the shell, window.open without a click", made().length === 0 && hub.get().tabs.length === 0, `${made().length} windows, ${hub.get().tabs.length} tabs`);
  {
    const sent = sentToBrowser.length;
    await clickIn(slides, "#ext");
    await until(() => sentToBrowser.length > sent, 2000);
    check("another site", sentToBrowser.slice(sent).join().includes("example.com/slides") && made().length === 0, `browser ${sentToBrowser.slice(sent).join(" ") || "none"}`);
    await clickIn(slides, "#present");
    // On the Space's own origin a link of the shell's page is told from the app's by nothing: both open the app's tab.
    const beside = await tabOf("slides");
    check("Present", !!beside?.getURL().endsWith("/apps/slides/present") && made().length === 0 && hash() === "/app/slides", `tab at ${beside?.getURL() ?? "none"}, ${made().length} windows`);
    views.close(conn, "app:slides");
    d.go("/");
  }

  // ---- in a tab of its own
  const wc = await ownTab("slides", "#present");
  const tab = views.tab(conn, "app:slides");
  if (!wc || !tab) return { ok: false, detail: `${out.join("; ")}; no tab` };
  const windows = () => views.popupsOf(conn, "app:slides");
  await within(wc.executeJavaScript("void window.open('present')"), 2000);
  await sleep(800);
  check("in its tab, window.open without a click", windows().length === 0, `${windows().length} windows`);
  const sent = sentToBrowser.length;
  await cdpClick(wc, "#ext");
  await until(() => sentToBrowser.length > sent, 2000);
  check("another site", sentToBrowser.slice(sent).join().includes("example.com/slides") && windows().length === 0, `browser ${sentToBrowser.slice(sent).join(" ") || "none"}`);
  await cdpClick(wc, "#present");
  await until(() => windows().length === 1 && !windows()[0]!.webContents.isLoading(), 4000);
  const presenter = windows()[0];
  const by = presenter ? await said(presenter.webContents, OPENER) : "no window";
  check("Present", windows().length === 1 && by === "the deck", `${windows().length} window, opened by ${by}, ${presenter ? presenter.getSize().join("×") : ""}`);
  if (presenter) {
    await cdpClick(presenter.webContents, "#audience");
    const exchange = await said(presenter.webContents, "window.__exchange");
    check("Audience from the presenter", windows().length === 2 && exchange === "pong:opener", `${windows().length} windows, exchange ${exchange}`);
    await cdpClick(presenter.webContents, "#audience");
    await sleep(900);
    check("Audience again: its window is reused", windows().length === 2, `${windows().length} windows`);
  }
  // Fullscreen in the tab: the view covers the window; Escape returns.
  await cdpClick(wc, "#fs");
  const [cw, ch] = win.getContentSize() as [number, number];
  const covers = () => {
    const b = tab.view.getBounds();
    return b.x === 0 && b.y === 0 && b.width === cw && b.height === ch;
  };
  const covered = await until(covers, 3000);
  wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
  const back = await until(() => tab.view.getBounds().y > 0, 3000);
  check("fullscreen, then Escape", covered && back, `covered ${covered}, back ${back}`);
  const all = windows();
  views.close(conn, "app:slides");
  check("its windows close with the tab", await until(() => all.length === 2 && all.every((w) => w.isDestroyed()), 2000), `${all.length} windows`);

  // ---- a package app on an origin of its own (the owner's Web Slides): Present, a relative target=_blank
  // rel=noopener link there, opens a window of the client (with no opener), not the browser.
  const deck = await ownTab("decks", "#present");
  await until(() => !!deck && !sameOrigin(deck.getURL(), sp.conn.url), 4000);
  const at = deck?.getURL() ?? "";
  const before = sentToBrowser.length;
  if (deck) await cdpClick(deck, "#present");
  const presenting = () => views.popupsOf(conn, "app:decks");
  await until(() => presenting().length === 1 && !presenting()[0]!.webContents.isLoading(), 4000);
  const shown = presenting()[0] ? await said(presenting()[0]!.webContents, "document.getElementById('presenting') ? document.getElementById('by').textContent : document.title") : "no window";
  check("Present on an origin of its own", !!deck && !sameOrigin(at, sp.conn.url) && presenting().length === 1 && presenting()[0]!.webContents.getURL() === `${origin(at)}/present/d1/` && shown === "none" && sentToBrowser.length === before, `tab at ${origin(at)}, ${presenting().length} window at ${presenting()[0]?.webContents.getURL() ?? ""}, opener ${shown}, browser ${sentToBrowser.slice(before).join(" ") || "none"}`);
  if (deck) await cdpClick(deck, "#away");
  await until(() => sentToBrowser.length > before, 2000);
  check("and another site from it", sentToBrowser.slice(before).join().includes("example.com/decks") && !!deck && sameOrigin(deck.getURL(), at), `browser ${sentToBrowser.slice(before).join(" ") || "none"}`);
  return { ok, detail: out.join("; ") };
}
