import { BrowserWindow } from "electron";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { origin } from "../../core/url.ts";
import { type DownloadsView, EMPTY_DOWNLOADS } from "../../shared/downloads.ts";
import type { Space } from "../spaces.ts";
import { cdpClick, type DriveDeps, type Found, shellOf, sleep } from "./helpers.ts";

/**
 * Downloads, driven with real mouse input against the fake Space's app Files (dev/fake-files.ts),
 * saved into the run's own `--downloads` folder. `downloads` checks every shape from the app's own tab
 * (and three from its page inside the shell): an attachment, a
 * `download` attribute, `target=_blank` and `window.open` to an attachment (the window that carried
 * it closes), a blob a script saves, an attachment on another site (the browser), a slow one
 * (progress on the bar and the Dock, a second click on it, Cancel in the list), one that breaks
 * (said, then Retry), the package app Decks' `target=_blank` to the Space's file, and the shell's
 * own: a blob it saves and a `target=_blank` link to a file of the Space (the tab that carried it
 * closes). The others stop at a state for its picture: running, failed, the notice at the start,
 * the notice at the end.
 */
export async function driveDownloads(d: DriveDeps, name: string, sp: Space): Promise<Found> {
  const { flags, hub, views, sentToBrowser, go } = d;
  const win = d.win();
  const dir = flags.downloads ? resolve(flags.downloads) : "";
  if (!dir) return { ok: false, detail: "no --downloads folder" };
  const dl = (): DownloadsView => (hub.get().features.downloads as DownloadsView | undefined) ?? EMPTY_DOWNLOADS;
  const until = async <T,>(fn: () => T | null | undefined | false, ms: number): Promise<T | null> => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      const v = fn();
      if (v) return v;
    }
    return null;
  };
  const shell = shellOf(d, sp);
  await until(() => sp.monitor.apps.some((a) => a.ref === "files"), 4000);
  // On an origin of its own: a link to it in the shell's page opens its tab.
  await shell.link(sp.monitor.apps.find((a) => a.ref === "files")?.link ?? "");
  const wc = await shell.tabOf("files");
  if (!wc) return { ok: false, detail: "no tab" };
  const items = (asked: string) => dl().items.filter((d) => d.asked === asked);
  const one = (asked: string, state: string) => items(asked).find((d) => d.state === state);
  const openList = async () => {
    if (!(await win!.webContents.executeJavaScript(`!!document.querySelector('.dk-dl-card')`))) await cdpClick(win!.webContents, ".dk-dl-btn");
    await sleep(400);
  };
  const out: string[] = [];
  let ok = true;
  const check = (label: string, pass: boolean, detail: string) => {
    out.push(`${label}: ${pass ? "ok" : "FAIL"} (${detail})`);
    if (!pass) ok = false;
  };

  if (name === "downloads-running" || name === "downloads-toast") {
    await cdpClick(wc, "#slow");
    await until(() => one("big.bin", "running")?.received, 4000);
    if (name === "downloads-running") {
      await sleep(900);
      await openList();
    } else await sleep(300);
    const d = one("big.bin", "running");
    return { ok: !!d, detail: d ? `big.bin ${d.received}/${d.total}, progress ${dl().progress.toFixed(2)}` : "not running" };
  }
  if (name === "downloads-saved") {
    await cdpClick(wc, "#same");
    const d = await until(() => one("report.pdf", "done"), 4000);
    await sleep(300);
    return { ok: !!d, detail: `report.pdf ${d?.state ?? "missing"}; notice ${dl().toast?.kind ?? "none"}` };
  }
  if (name === "downloads-failed") {
    await cdpClick(wc, "#same");
    await until(() => one("report.pdf", "done"), 4000);
    await cdpClick(wc, "#fail");
    const d = await until(() => one("broken.zip", "failed"), 15000);
    await openList();
    return { ok: !!d, detail: `broken.zip ${d ? `${d.state} (${d.failure})` : "not failed"}` };
  }

  // Each shape that stays in the client: saved into the folder, in the list, no window left, nothing to the browser, the tab still in front.
  const shapes: [string, string, string][] = [
    ["#same", "report.pdf", "an attachment"],
    ["#attr", "notes.txt", "a download attribute"],
    ["#blank", "slides.pdf", "target=_blank to an attachment"],
    ["#open", "sheet.csv", "window.open to an attachment"],
    ["#blob", "export.json", "a blob a script saves"],
  ];
  for (const [sel, asked, what] of shapes) {
    const sent = sentToBrowser.length;
    const tabs = views.list(sp.conn.id).length;
    const clicked = await cdpClick(wc, sel);
    const d = await until(() => one(asked, "done"), 5000);
    await sleep(500);
    const onDisk = !!d && existsSync(join(dir, d.name));
    const windows = views.popupsOf(sp.conn.id, "app:files").length;
    const front = hub.get().route === "/app/app%3Afiles";
    check(what, clicked && !!d && onDisk && windows === 0 && sentToBrowser.length === sent && views.list(sp.conn.id).length === tabs && front, `${d ? `${d.name} ${d.state}, on disk ${onDisk}, from ${d.from}` : "no download"}; windows ${windows}; browser ${sentToBrowser.length - sent}; tabs ${tabs}→${views.list(sp.conn.id).length}; tab in front ${front}`);
  }
  // The Space's own address from the app's page on its own origin: a tab of the client carries it, closes, and the app's tab is in front again.
  {
    const sent = sentToBrowser.length;
    await cdpClick(wc, "#space");
    const d = await until(() => one("space-report.pdf", "done"), 5000);
    await sleep(800);
    const pageTabs = views.list(sp.conn.id).filter((x) => x.id.startsWith("page:")).length;
    const front = hub.get().route === "/app/app%3Afiles";
    check("the Space's file from an app on its own origin", !!d && pageTabs === 0 && front && sentToBrowser.length === sent, `${d ? `${d.name} from ${d.from}` : "no download"}; page tabs ${pageTabs}; tab in front ${front}; browser ${sentToBrowser.length - sent}`);
  }
  // Another site: the browser (the limit), nothing in the list; only its origin is printed.
  {
    const sent = sentToBrowser.length;
    await cdpClick(wc, "#cross");
    await sleep(900);
    const handed = sentToBrowser.slice(sent).map((u) => origin(u) ?? "?");
    check("an attachment on another site", handed.length === 1 && handed[0] !== origin(sp.conn.url) && !items("photo.jpg").length, `browser ${handed.join(" ") || "none"}; in the list ${items("photo.jpg").length}`);
  }
  // Slow: progress on the bar and the Dock; a second click while it runs; Cancel both in the list.
  {
    await cdpClick(wc, "#slow");
    const first = await until(() => one("big.bin", "running")?.received, 4000);
    const progress = dl().progress;
    const ring = Boolean(await win!.webContents.executeJavaScript(`!!document.querySelector('.dk-dl-btn.running .dk-dl-ring')`));
    await cdpClick(wc, "#slow");
    const two = await until(() => items("big.bin").filter((d) => d.state === "running").length === 2, 4000);
    const again = dl().toast?.kind;
    const names = items("big.bin").map((d) => d.name);
    const count = String(await win!.webContents.executeJavaScript(`document.querySelector('.dk-dl-count')?.textContent ?? ''`));
    check("a slow one: progress", !!first && progress > 0 && progress < 1 && ring, `received ${first}; progress bar ${progress.toFixed(3)}; ring ${ring}`);
    check("a second click while it runs", !!two && again === "again" && new Set(names).size === 2 && count === "2", `running ${items("big.bin").length}, names ${names.join(" | ")}; notice ${again}; count ${count}`);
    await openList();
    for (let i = 0; i < 2; i++) {
      await cdpClick(win!.webContents, ".dk-dl-item.running .btn2");
      await sleep(500);
    }
    const cancelled = await until(() => items("big.bin").every((d) => d.state === "cancelled") && items("big.bin"), 3000);
    await sleep(500);
    const left = (cancelled || []).filter((d) => existsSync(join(dir, d.name))).length;
    check("Cancel in the list", !!cancelled && left === 0 && dl().progress === -1, `${items("big.bin").map((d) => d.state).join(", ")}; files left ${left}; progress bar ${dl().progress}`);
    await win!.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(300);
  }
  // One that breaks: said in the list and the notice, then Retry from the list.
  {
    await cdpClick(wc, "#fail");
    const failed = await until(() => one("broken.zip", "failed"), 15000);
    const notice = dl().toast?.kind;
    await openList();
    const said = String(await win!.webContents.executeJavaScript(`document.querySelector('.dk-dl-item.failed small')?.textContent ?? ''`));
    await cdpClick(win!.webContents, ".dk-dl-item.failed .btn2");
    const retried = await until(() => one("broken.zip", "done"), 8000);
    const onDisk = !!retried && existsSync(join(dir, retried.name));
    check("one that breaks, then Retry", !!failed && failed.failure === "network" && notice === "failed" && said.length > 0 && !!retried && onDisk && !one("broken.zip", "failed"), `failed ${failed?.failure ?? "no"}; notice ${notice}; list says "${said}"; retried ${retried?.state ?? "no"}, on disk ${onDisk}`);
    await win!.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(300);
  }
  // A package app on its own origin: target=_blank to a file on the Space (one of its own origins): the window that carried it closes.
  {
    go("/");
    const deck = await shell.ownTab("decks", "#handout");
    // Its address on the Space leads to its own origin.
    await until(() => !!deck && !deck.isLoading() && origin(deck.getURL()) !== origin(sp.conn.url), 4000);
    const sent = sentToBrowser.length;
    const clicked = !!deck && (await cdpClick(deck, "#handout"));
    const d = await until(() => one("handout.pdf", "done"), 5000);
    await sleep(600);
    const windows = views.popupsOf(sp.conn.id, "app:decks").length;
    check("an app on its own origin, target=_blank to the Space's file", clicked && !!d && windows === 0 && sentToBrowser.length === sent && hub.get().route === "/app/app%3Adecks", `${d ? `${d.name} from ${d.from}` : "no download"}; windows ${windows}; browser ${sentToBrowser.length - sent}; route ${hub.get().route}`);
    views.close(sp.conn.id, "app:decks");
  }
  // The shell's own page: a blob it saves (as Settings' theme export) and a target=_blank link to a file of the Space.
  {
    go("/");
    await sleep(500);
    await shell.js(`(() => {
      const a = document.createElement('a'); a.id = 'dl-blob'; a.textContent = 'theme'; a.style.cssText = 'position:fixed;z-index:99999;left:40%;top:40%;padding:8px;background:#fff;color:#000';
      a.href = URL.createObjectURL(new Blob(['{"theme":"warm"}'], { type: 'application/json' })); a.download = 'panel-theme.json';
      document.body.append(a);
    })()`);
    await cdpClick(shell.page()!, "#dl-blob");
    const blob = await until(() => one("panel-theme.json", "done"), 4000);
    await shell.js("document.getElementById('dl-blob').remove()");
    check("the shell saves a blob", !!blob && existsSync(join(dir, blob.name)), blob ? `${blob.name} from ${blob.from}` : "no download");
    const sent = sentToBrowser.length;
    await shell.link("/files/panel-note.pdf");
    const note = await until(() => one("panel-note.pdf", "done"), 5000);
    await sleep(800);
    const pageTabs = views.list(sp.conn.id).filter((x) => x.id.startsWith("page:")).length;
    check("the shell's target=_blank to a file of the Space", !!note && pageTabs === 0 && hub.get().route === "/" && sentToBrowser.length === sent, `${note ? `${note.name} from ${note.from}` : "no download"}; page tabs ${pageTabs}; route ${hub.get().route}; browser ${sentToBrowser.length - sent}`);
  }
  // The app's page inside the shell: the same, from a frame.
  {
    const frame = await shell.app("files", "#same");
    const sent = sentToBrowser.length;
    const had = new Set(dl().items.map((x) => x.id));
    const saved: string[] = [];
    for (const sel of ["#same", "#blank", "#blob"]) {
      if (frame) await shell.clickIn(frame, sel);
      const one = await until(() => dl().items.find((x) => x.state === "done" && !had.has(x.id)), 5000);
      if (!one) continue;
      had.add(one.id);
      if (existsSync(join(dir, one.name))) saved.push(one.name);
      await sleep(500);
    }
    const windows = BrowserWindow.getAllWindows().filter((w) => w !== win && /^https?:|^$/.test(w.webContents.getURL())).length;
    check("three from its page inside the shell", saved.length === 3 && windows === 0 && sentToBrowser.length === sent && shell.hash() === "/app/files", `saved ${saved.join(", ")}; windows ${windows}; browser ${sentToBrowser.length - sent}; at ${shell.hash()}`);
  }
  // Back on the tab, the list open for the picture: what this run downloaded.
  go("/app/app%3Afiles");
  await sleep(500);
  await openList();
  const onDisk = readdirSync(dir).sort();
  out.push(`folder: ${onDisk.join(", ")}`);
  return { ok, detail: out.join("; ") };
}
