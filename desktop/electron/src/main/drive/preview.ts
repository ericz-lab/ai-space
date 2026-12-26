/**
 * `--drive=preview` (docs/electron-desktop.md#the-develop-preview, Testing): the Develop page's
 * Preview driven in a hidden run as a person would, against a real Space with a Develop session and
 * a small local page (`AI_SPACE_PREVIEW_SESSION`, `AI_SPACE_PREVIEW_PAGE`: the session's id and the
 * page's address). Clicks and keys are CDP input, in the panel's frame and in the previewed page; a
 * picture of the window with the preview's view drawn in is saved after each step beside the run's
 * `--screenshot` file. Prints what it found.
 */
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import type { BrowserWindow, WebContents, WebFrameMain } from "electron";
import type { PreviewViews } from "../preview-views.ts";
import { composeShot } from "../compose.ts";

export type PreviewDriveDeps = {
  win: BrowserWindow;
  conn: string;
  views: PreviewViews;
  panelFrame(): WebFrameMain | undefined;
  panelHash(hash: string): void;
  click(wc: WebContents, at: [number, number]): Promise<boolean>;
  key(wc: WebContents, key: string, code: string, keyCode: number, modifiers?: number): Promise<void>;
  scale: number;
  out: string;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function drivePreview(d: PreviewDriveDeps): Promise<{ ok: boolean; detail: string }> {
  const session = Number(process.env.AI_SPACE_PREVIEW_SESSION);
  const page = process.env.AI_SPACE_PREVIEW_PAGE ?? "";
  if (!session || !page) return { ok: false, detail: "AI_SPACE_PREVIEW_SESSION and AI_SPACE_PREVIEW_PAGE are needed" };
  const out: string[] = [];
  let ok = true;
  const check = (what: string, pass: boolean, detail: string) => {
    ok &&= pass;
    out.push(`${pass ? "ok" : "FAIL"} ${what}: ${detail}`);
    console.log(`[drive] ${pass ? "ok" : "fail"} preview ${what}: ${detail}`);
  };
  const inPanel = async <T>(code: string): Promise<T> => (await d.panelFrame()?.executeJavaScript(code).catch((e: Error) => `error ${e.message}`)) as T;
  const frameAt = async () => (await d.win.webContents.executeJavaScript(`(() => { const f = [...document.querySelectorAll('.dk-frame iframe')].find((f) => f.getBoundingClientRect().width > 0); const b = f.getBoundingClientRect(); return [b.x, b.y]; })()`)) as [number, number];
  /** A click on an element of the panel (a person's, in the window). */
  const clickPanel = async (find: string): Promise<boolean> => {
    const r = await inPanel<[number, number] | null>(`(() => { const e = ${find}; if (!e) return null; const b = e.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`);
    if (!Array.isArray(r)) return false;
    const [fx, fy] = await frameAt();
    return d.click(d.win.webContents, [fx + r[0], fy + r[1]]);
  };
  const view = () => d.views.list().find((v) => v.session === session);
  const pageWc = () => d.views.webContentsOf(d.conn, session);
  const until = async (cond: () => boolean | Promise<boolean>, ms: number) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await cond()) return true;
      await sleep(100);
    }
    return false;
  };
  let n = 0;
  const shot = async (name: string) => {
    // A hidden run paints when asked: the first picture asks, the second is the frame that follows.
    d.win.webContents.invalidate();
    await d.win.webContents.capturePage();
    await sleep(700);
    let image = await d.win.webContents.capturePage();
    for (const v of d.views.list()) {
      const wc = d.views.webContentsOf(v.conn, v.session);
      if (!v.onWindow || !v.bounds || !wc) continue;
      image = composeShot(image, await wc.capturePage(), v.bounds, d.scale);
    }
    const file = join(d.out, `preview-${String(++n).padStart(2, "0")}-${name}.png`);
    await writeFile(file, image.toPNG());
    out.push(`picture ${file}`);
  };
  const typeAddress = (url: string) => inPanel(`(() => { const i = document.querySelector('.dp-pv-native .dp-pv-address'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; i.focus(); set.call(i, ${JSON.stringify(url)}); i.dispatchEvent(new Event('input', { bubbles: true })); i.form.requestSubmit(); return true; })()`);
  const composerText = () => inPanel<string>(`[...document.querySelectorAll('.develop-pick-chip, .orders-chips img')].map((e) => e.tagName === 'IMG' ? '[image]' : e.textContent).join(' | ')`);

  // The Develop page on the session, then its Preview tab.
  await sleep(2500);
  d.panelHash(`develop=${session}`);
  await until(async () => (await inPanel<boolean>(`!!document.querySelector('.develop-tab[data-tab="preview"]')`)) === true, 15000);
  await clickPanel(`document.querySelector('.develop-tab[data-tab="preview"]')`);
  const native = await until(async () => (await inPanel<boolean>(`!!document.querySelector('.dp-pv-native')`)) === true, 8000);
  check("the tab is the client's own", native, native ? "NativePreview drawn" : "the framed tab");
  if (!native) return { ok: false, detail: out.join("; ") };

  // 1. The page shown, typed in the address field.
  await typeAddress(page);
  const shown = await until(() => !!view()?.onWindow && view()!.url.startsWith(page), 10000);
  await sleep(800);
  const title = pageWc()?.getTitle() ?? "";
  const iso = await pageWc()
    ?.executeJavaScript(`JSON.stringify({ space: typeof window.space, require: typeof require, process: typeof process, cookie: document.cookie })`)
    .catch(() => "?");
  const part = pageWc()?.session.getStoragePath() ?? "";
  check("the page shown", shown, `${view()?.url} "${title}" at ${JSON.stringify(view()?.bounds)}; page sees ${iso}; storage ${part.replace(/^.*\/Partitions\//, "Partitions/")}`);
  await shot("page");

  // 2. Navigation: a link in the page, the address follows, Back.
  const link = (await pageWc()?.executeJavaScript(`(() => { const b = document.querySelector('a#next').getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`)) as [number, number];
  await d.click(pageWc()!, link);
  const moved = await until(() => !!view()?.url.endsWith("/next"), 5000);
  await sleep(400);
  const addr = await inPanel<string>(`document.querySelector('.dp-pv-native .dp-pv-address').value`);
  check("a link followed", moved && addr.endsWith("/next"), `view ${view()?.url}, address field ${addr}`);
  await clickPanel(`document.querySelector('.dp-pv-native .dp-pv-bar button[aria-label="Back"]')`);
  const back = await until(() => view()?.url === page || view()?.url === `${page.replace(/\/$/, "")}/`, 5000);
  check("Back", back, `view ${view()?.url}`);

  // 3. A page that refuses frames, shown.
  await typeAddress(`${page.replace(/\/$/, "")}/deny`);
  const deny = await until(() => !!view()?.onWindow && !!view()?.url.endsWith("/deny"), 8000);
  await sleep(600);
  const denyText = String(await pageWc()?.executeJavaScript("document.body.innerText").catch(() => ""));
  check("a page with X-Frame-Options: DENY shown", deny && denyText.includes("refuses"), `view ${view()?.url}, text "${denyText.slice(0, 60)}"`);
  await shot("deny");
  await typeAddress(page);
  await until(() => !!view()?.onWindow && !view()?.url.endsWith("/deny"), 8000);
  await sleep(1500);

  // 4. Pick: the page's own forged clicks pick nothing; the person's click picks the button.
  await clickPanel(`document.querySelector('.dp-pv-native .dp-pv-pick')`);
  await sleep(300);
  await pageWc()?.executeJavaScript(`window.__forge = true`);
  await sleep(1500);
  const forged = await composerText();
  const pay = (await pageWc()?.executeJavaScript(`(() => { window.__forge = false; const b = document.querySelector('button.primary').getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`)) as [number, number];
  if (pageWc()?.debugger.isAttached() === false) pageWc()?.debugger.attach("1.3");
  await pageWc()?.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(pay[0]), y: Math.round(pay[1]) });
  await sleep(300);
  await shot("picking");
  await d.click(pageWc()!, pay);
  const picked = await until(async () => (await composerText()).includes("button.primary"), 5000);
  check("the page's forged clicks picked nothing", !forged.includes("‹"), `composer before the click: "${forged}"`);
  check("an element picked on a page without the widget script", picked, `composer: "${await composerText()}"`);

  // 5. Capture: the menu over the page (the view gives way to its picture), then the element's picture into the composer.
  await clickPanel(`[...document.querySelectorAll('.dp-pv-native .dp-scope')].find((b) => b.getAttribute('aria-haspopup') === 'menu')`);
  await sleep(300);
  const overlaps = await inPanel<boolean>(`(() => { const m = document.querySelector('.dp-pv-menu').getBoundingClientRect(); const h = document.querySelector('.dp-pv-host').getBoundingClientRect(); return m.bottom > h.top + 1 && m.top < h.bottom && m.right > h.left && m.left < h.right; })()`);
  const right = await until(() => (overlaps ? view()?.mode === "freeze" && !view()?.onWindow : view()?.mode === "show" && !!view()?.onWindow), 3000);
  const img = await inPanel<boolean>(`!!document.querySelector('.dp-pv-frozen')`);
  check(
    overlaps ? "a menu of the panel over the page: the view leaves, its picture stays" : "a menu of the panel beside the page: the view stays",
    right && img === overlaps,
    `menu over the page ${overlaps}, mode ${view()?.mode}, on window ${view()?.onWindow}, picture ${img}`,
  );
  await shot("menu-over-page");
  const images = async () => (await composerText()).split("[image]").length - 1;
  const before = await images();
  await clickPanel(`[...document.querySelectorAll('.dp-pv-menu button')][1]`);
  const back2 = await until(() => !!view()?.onWindow, 3000);
  const attached = await until(async () => (await images()) === before + 1, 5000);
  check("a capture attached", attached && back2, `composer: "${await composerText()}"; view back ${back2}`);
  await shot("captured");

  // 6. The console: its count in the tab, its list, sent to the agent.
  const badge = await inPanel<string>(`document.querySelector('.dp-pv-console .dp-badge')?.textContent ?? ''`);
  await clickPanel(`document.querySelector('.dp-pv-console')`);
  await sleep(600);
  const lines = await inPanel<string>(`[...document.querySelectorAll('.dp-pv-log')].map((l) => l.innerText.replace(/\\s+/g, ' ')).join(' || ')`);
  check("console errors and failed requests listed", Number(badge) >= 3 && lines.includes("boom from the page") && lines.includes("404") && lines.includes("refused by the preview"), `badge ${badge}; ${lines.slice(0, 600)}`);
  await shot("console");
  await clickPanel(`[...document.querySelectorAll('.dp-pv-logs button')].find((b) => /Send to the agent/.test(b.textContent))`);
  const sent = await until(async () => /console/i.test(await composerText()), 3000);
  check("the console sent to the agent as a chip", sent, `composer: "${await composerText()}"`);
  await clickPanel(`document.querySelector('.dp-pv-console')`);
  await sleep(300);

  // 7. A dialog of the panel over the page (Develop's directory picker).
  await clickPanel(`[...document.querySelectorAll('button')].find((b) => /Add project/.test(b.textContent))`);
  const covered = await until(() => view()?.mode === "freeze" && !view()?.onWindow, 4000);
  const dialog = await inPanel<string>(`JSON.stringify(document.querySelector('.develop-picker')?.getBoundingClientRect() ?? null)`);
  check("a panel dialog is not covered by the view", covered, `mode ${view()?.mode}, on window ${view()?.onWindow}, dialog at ${dialog}`);
  await shot("dialog-over-page");
  await d.key(d.win.webContents, "Escape", "Escape", 27);
  const uncovered = await until(() => view()?.mode === "show" && !!view()?.onWindow, 4000);
  check("the dialog closed, the page back", uncovered, `mode ${view()?.mode}`);

  // 8. Another tab of the panels: the view leaves the window.
  await clickPanel(`document.querySelector('.develop-tab[data-tab="changes"]')`);
  const gone = await until(() => !view()?.onWindow, 3000);
  check("the view gone when the tab is hidden", gone, `mode ${view()?.mode}, on window ${view()?.onWindow}`);
  await shot("tab-hidden");
  await clickPanel(`document.querySelector('.develop-tab[data-tab="preview"]')`);
  const again = await until(() => !!view()?.onWindow, 5000);
  check("back on the tab, the same page", again, `${view()?.url}`);
  return { ok, detail: out.join("; ") };
}
