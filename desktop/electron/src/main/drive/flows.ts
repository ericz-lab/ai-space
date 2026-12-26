/**
 * The window's driven flows (`--drive=<flow>` in a hidden `--screenshot` run; dev/screenshots.ts runs
 * them, docs/electron-desktop.md#testing): each one done in the window as a person would, against the
 * fake Space, returning what it found; the picture is taken after it (src/main/drive/screenshot.ts).
 * The longer ones have files of their own: builtins.ts, settings.ts, downloads.ts, and the recorders
 * flicker.ts, flicker-settings.ts, bar-tint.ts, preview.ts.
 */
import { nativeTheme, screen, webContents } from "electron";
import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { origin, sameOrigin } from "../../core/url.ts";
import { badgeCount } from "../../shared/live.ts";
import { totalUnread } from "../../shared/notifications.ts";
import { isSettingsUrl } from "../../shared/scheme.ts";
import { openEntry } from "../../shared/open.ts";
import { previewViews } from "../features/preview.ts";
import { AppTray } from "../tray.ts";
import { trayModel } from "../tray-menu.ts";
import { SIGNIN_TAB } from "../views.ts";
import { driveBarTint } from "./bar-tint.ts";
import { driveBuiltins } from "./builtins.ts";
import { driveDownloads } from "./downloads.ts";
import { driveFlicker } from "./flicker.ts";
import { driveSettingsFlicker } from "./flicker-settings.ts";
import { cdpClick, cdpKey, contentsCount, type DriveDeps, type Found, pages, sleep, within } from "./helpers.ts";
import { drivePreview } from "./preview.ts";
import { driveShell } from "./shell.ts";
import { driveSettings, driveSettingsAlone } from "./settings.ts";

/** A developer flow, run in the window as a person would (`--drive`), with what it found. */
export async function drive(d: DriveDeps, name: string): Promise<Found> {
  const { ctx, flags, platform, hub, views, spaces, sockets, sentToBrowser, requested, go, perform, runPanel, runCommand, lang, t, panelHash, panelFrame, log: say } = d;
  const { panelText, pageEval, personClick } = pages(d);
  const win = d.win();
  if (name === "first-launch-install") {
    // Connect to Local on a computer with none: the bundled Server's installer runs (a stub payload).
    await win!.webContents.executeJavaScript("document.querySelector('.dk-choice')?.click()");
    await sleep(2500);
    const fl = hub.get().firstLaunch;
    return { ok: fl.phase === "installing" && fl.stage === "placing", detail: fl.phase === "installing" ? `installing ${fl.stage} ${fl.progress.toFixed(3)}` : `phase ${fl.phase}` };
  }
  if (name === "settings-alone") return driveSettingsAlone(d);
  const sp = spaces.get(d.selected());
  if (!sp) return { ok: false, detail: "no Space" };
  if (name === "timing") {
    // A built-in's tile clicked on home → the first frame that shows its page, first open and again,
    // and what the open asked the Space for (`requested`). The frame is the page's own animation
    // frame in which the panel's document first holds the page in front (it is drawn right after).
    const out: string[] = [];
    let worst = 0;
    // The panel's start settles first (its second look at the catalogue, its streams), so only the open's own requests are counted.
    await sleep(4000);
    const contents = contentsCount();
    for (const b of ["settings", "inbox", "terminal"]) {
      const id = `builtin:${b}`;
      for (const round of ["first", "again"]) {
        runPanel({ screen: 1 });
        await sleep(1500);
        await panelFrame()?.executeJavaScript(`(() => { window.__shownAt = 0; const look = () => { const o = document.documentElement.classList.contains('page-mode') && document.querySelector('.overlay:not(.off)'); if (o && o.innerText.trim().length > 10) window.__shownAt = performance.timeOrigin + performance.now(); else requestAnimationFrame(look); }; requestAnimationFrame(look); })()`);
        let t0 = 0;
        await personClick(win!.webContents, `document.querySelector('.page:not([inert]) .tile[data-entry="builtin:${b}"]')`, true, () => (t0 = Date.now()));
        let at = 0;
        while (!at && Date.now() - t0 < 5000) {
          at = Number(await panelFrame()?.executeJavaScript("window.__shownAt"));
          if (!at) await sleep(5);
        }
        const ms = at ? Math.round(at - t0) : -1;
        worst = Math.max(worst, ms < 0 ? 9999 : ms);
        await sleep(1500);
        const paths = requested.filter((r) => r.at >= t0 && !r.path.startsWith("/_desktop/")).map((r) => r.path.replace(/\?.*/, ""));
        out.push(`${b} ${round}: ${ms} ms, route ${hub.get().route === `/app/${encodeURIComponent(id)}` ? "its tab" : hub.get().route}, requests ${paths.length} [${[...new Set(paths)].join(" ")}]`);
        go("/");
        await sleep(600);
      }
    }
    const made = contentsCount() - contents;
    return { ok: worst <= 100 && made === 0, detail: `${out.join("; ")}; new pages ${made}` };
  }
  if (name === "shell" || name.startsWith("shell-")) return driveShell(d, name, sp);
  if (name === "settings") return driveSettings(d, sp);
  // The Develop page's Preview against a real Space and a local page (src/main/drive/preview.ts).
  if (name === "preview" && previewViews)
    return drivePreview({ win: win!, conn: sp.conn.id, views: previewViews, panelFrame, panelHash: (h) => panelHash(sp.conn.id, h), click: cdpClick, key: cdpKey, scale: screen.getDisplayMatching(win!.getBounds()).scaleFactor, out: dirname(flags.screenshot ?? ".") });
  if (name === "signin-builtin") {
    const before: string = sp.monitor.status.kind;
    const now = () => sp.monitor.status.kind as string;
    await panelFrame()?.executeJavaScript(`(() => { const i = document.querySelector('.auth-card input[type=password]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'fake'); i.dispatchEvent(new Event('input', { bubbles: true })); setTimeout(() => document.querySelector('.auth-card button[type=submit]').click(), 100); })()`);
    await sleep(3000);
    const text = await panelText();
    return { ok: before === "signin" && now() === "ready" && text.includes("Notes"), detail: `status ${before} → ${sp.monitor.status.kind}; panel shows Notes: ${text.includes("Notes")}` };
  }
  if (name === "signin-access") {
    const before: string = sp.monitor.status.kind;
    const now = () => sp.monitor.status.kind as string;
    views.signIn(sp);
    go("/signin");
    await sleep(2000);
    const view = views.tab(sp.conn.id, SIGNIN_TAB)?.view.webContents;
    const at = view?.getURL() ?? "";
    await view?.executeJavaScript("document.getElementById('signin').click()");
    await sleep(3500);
    const text = await panelText();
    return { ok: before === "signin" && now() === "ready" && hub.get().route === "/" && text.includes("Notes"), detail: `status ${before} → ${sp.monitor.status.kind}; sign-in page ${at.replace(/\?.*/, "")}; route ${hub.get().route}; panel shows Notes: ${text.includes("Notes")}` };
  }
  if (name === "signin-both") {
    // The access layer, then the Space's own sign-in: the view ends after the first, and the panel's card asks for the password.
    const kind = () => sp.monitor.status.kind as string;
    views.signIn(sp);
    go("/signin");
    await sleep(2000);
    await views.tab(sp.conn.id, SIGNIN_TAB)?.view.webContents.executeJavaScript("document.getElementById('signin').click()");
    await sleep(3500);
    const ended = !views.tab(sp.conn.id, SIGNIN_TAB) && hub.get().route === "/";
    const card = await panelFrame()?.executeJavaScript("!!document.querySelector('.auth-card input[type=password]')").catch(() => false);
    if (!ended || !card) return { ok: false, detail: `after the access layer: view ended ${ended}; route ${hub.get().route}; status ${JSON.stringify(sp.monitor.status)}; the panel's card ${card}` };
    await panelFrame()?.executeJavaScript(`(() => { const i = document.querySelector('.auth-card input[type=password]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'fake'); i.dispatchEvent(new Event('input', { bubbles: true })); setTimeout(() => document.querySelector('.auth-card button[type=submit]').click(), 100); })()`);
    await sleep(3000);
    const text = await panelText();
    return { ok: kind() === "ready" && hub.get().route === "/" && text.includes("Notes"), detail: `view ended, the panel's card asked; status ${kind()}; route ${hub.get().route}; panel shows Notes: ${text.includes("Notes")}` };
  }
  if (name === "signin-late") {
    // Signed in with no page load of the view after it (it stays on the access layer's page): the client's own look ends the view.
    views.signIn(sp);
    go("/signin");
    await sleep(2000);
    await sp.session.cookies.set({ url: sp.conn.url, name: "fake_access", value: "ok", path: "/" });
    await sp.monitor.fresh();
    await sleep(2500);
    const ended = !views.tab(sp.conn.id, SIGNIN_TAB);
    const text = await panelText();
    return { ok: ended && hub.get().route === "/" && text.includes("Notes"), detail: `status ${sp.monitor.status.kind}; view ended ${ended}; route ${hub.get().route}; panel shows Notes: ${text.includes("Notes")}` };
  }
  if (name === "panel-commands") {
    // The menu's Inbox is the Inbox's tab, as its tile opens it; Home and Screens move the panel.
    const out: string[] = [];
    runCommand("inbox");
    await sleep(1800);
    const inbox = hub.get().route === `/app/${encodeURIComponent("builtin:inbox")}` && (await pageEval("builtin:inbox", "document.body.innerText.includes('Mark all read')")) === true;
    out.push(`inbox tab ${inbox}`);
    runCommand("home");
    await sleep(1200);
    const lib = hub.get().route === "/" && (await panelFrame()?.executeJavaScript("document.documentElement.dataset.panelPage === 'library'"));
    out.push(`library ${lib}`);
    runCommand("screens");
    await sleep(1200);
    const home = await panelFrame()?.executeJavaScript("document.documentElement.dataset.panelPage !== 'library'");
    out.push(`home ${home}`);
    return { ok: !!inbox && !!lib && !!home, detail: out.join(", ") };
  }
  if (name === "terminal") {
    // The Terminal's tab (a page of the panel's own document): a session, its socket (through ws-bridge.ts), typing, the echo.
    runCommand("terminal");
    await sleep(2000);
    const id = "builtin:terminal";
    const js = (code: string) => pageEval(id, code);
    await js(`document.querySelector('.overlay:not(.off) .term .term-new')?.click()`);
    await sleep(2000);
    const open = await js(`!!document.querySelector('.term-tab.open')`);
    const during = sockets.count;
    await js(`(() => { const t = document.querySelector('.overlay:not(.off) .term-pane:not([hidden]) .xterm-helper-textarea') || [...document.querySelectorAll('.overlay:not(.off) .xterm-helper-textarea')].pop(); t.focus(); t.dispatchEvent(new InputEvent('input', { data: 'echo hello-desktop', inputType: 'insertText', bubbles: true })); })()`);
    await sleep(1200);
    const screen = String((await js(`[...document.querySelectorAll('.xterm-rows')].map((r) => r.innerText).join('\\n')`)) ?? "");
    // Aborting the page's stream lets go of the Space's socket (Electron cancels the handler's stream).
    const before = sockets.count;
    await js(`(async () => { const a = (window.__driveAbort = new AbortController()); const t = await (await fetch('/api/terminal/sessions', { method: 'POST', body: '{}' })).json(); const r = await fetch('/_desktop/ws', { method: 'POST', body: JSON.stringify({ url: '/api/terminal/ws?ticket=' + t.ticket }), signal: a.signal }); await r.body.getReader().read(); })()`);
    const peak = sockets.count;
    await js(`window.__driveAbort.abort()`);
    await sleep(1000);
    const afterAbort = sockets.count;
    // The tab mounted afresh (Reload): its sockets go with the page it had.
    views.command(sp.conn.id, id, "reload");
    await sleep(2500);
    const afterReload = sockets.count;
    const echoed = screen.includes("echo hello-desktop");
    return {
      ok: !!open && during === 1 && echoed && peak === before + 1 && afterAbort === before && afterReload === 0,
      detail: `route ${hub.get().route}; session open ${open}; sockets ${during}; echo on screen ${echoed}; aborted stream ${before}→${peak}→${afterAbort}; after reload ${afterReload}`,
    };
  }
  if (name === "direct-local") {
    // A Space on this computer (the fake with `local`): the panel's tile carries the app's loopback
    // address, a click opens it as the app's tab in the Space's session, and the tab's own origin gets
    // the microphone (with --fake-media).
    const js = (code: string) => panelFrame()?.executeJavaScript(code);
    const clockHref = async () => String(await js(`[...document.querySelectorAll('a')].find((a) => a.innerText.split('\\n').some((l) => l.trim() === 'Clock'))?.href ?? ''`));
    // The home screen seeds only the first apps; with more in the catalogue the tile is in the library.
    if (!(await clockHref())) {
      runPanel({ page: "library" });
      await sleep(1500);
    }
    const href = await clockHref();
    await js(`[...document.querySelectorAll('a')].find((a) => a.innerText.split('\\n').some((l) => l.trim() === 'Clock'))?.click()`);
    await sleep(2500);
    const view = views.tab(sp.conn.id, "app:clock")?.view.webContents;
    const at = view?.getURL() ?? "";
    const text = String((await view?.executeJavaScript("document.body.innerText").catch(() => "")) ?? "");
    const mic = String((await view?.executeJavaScript(`navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => (s.getTracks().forEach((t) => t.stop()), 'granted'), (e) => e.name)`).catch((e: Error) => e.message)) ?? "");
    const loopback = /^http:\/\/127\.0\.0\.1:\d+\/$/.test(href);
    return {
      ok: loopback && at === href && hub.get().route === "/app/app%3Aclock" && text.includes("Clock") && mic === "granted",
      detail: `tile ${href}; route ${hub.get().route}; tab at ${at}; tab shows Clock: ${text.includes("Clock")}; microphone in the tab ${mic}`,
    };
  }
  if (name === "voice") {
    // The panel's own mic button in the command box: the microphone of this origin, its socket, the transcript.
    const js = (code: string) => panelFrame()?.executeJavaScript(code);
    const mic = String(await js(`navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => (s.getTracks().forEach((t) => t.stop()), 'granted'), (e) => e.name)`));
    await js(`document.querySelector('.omni-mic.idle')?.click()`);
    await sleep(2500);
    const recording = String(await js(`document.querySelector('.omni-mic')?.className ?? 'none'`));
    await js(`document.querySelector('.omni-mic')?.click()`);
    await sleep(2500);
    const text = String(await js(`document.querySelector('.omni-field')?.value ?? ''`));
    const error = String(await js(`document.querySelector('.omni-error')?.innerText ?? ''`));
    const bytes = Number(/Heard (\d+) bytes/.exec(text)?.[1] ?? 0);
    return { ok: mic === "granted" && recording.includes("recording") && bytes > 0 && sockets.count === 0, detail: `microphone ${mic}; button ${recording}; field "${text}"${error ? `; error "${error}"` : ""}; sockets left ${sockets.count}` };
  }
  if (name === "theme") {
    // A theme and a mode picked in Settings (its tab, the panel's page): the page paints them at once,
    // the panel's frame takes them from the shared storage, the window (its bar, Settings) takes the
    // panel's tokens, and the mode becomes the client's; then Settings › Appearance reaches the
    // panel and the tab at once; a reloaded panel keeps both.
    const js = (code: string) => panelFrame()?.executeJavaScript(code);
    const tab = (code: string) => pageEval("builtin:settings", code);
    const read = `JSON.stringify({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(), accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() })`;
    type Look = { theme: string; bg: string; accent: string };
    const look = async () => ({ panel: JSON.parse(String(await js(read))) as Look, shell: JSON.parse(String(await win!.webContents.executeJavaScript(read))) as Look, tab: JSON.parse(String((await tab(read)) ?? "{}")) as Look, barBg: String(await win!.webContents.executeJavaScript(`getComputedStyle(document.querySelector('.dk-bar')).backgroundColor`)) });
    const same = (l: Awaited<ReturnType<typeof look>>) => l.panel.theme === l.shell.theme && l.panel.bg === l.shell.bg && l.panel.accent === l.shell.accent && l.tab.theme === l.panel.theme && l.tab.bg === l.panel.bg;
    const pick = (i: number, value: string) => tab(`(() => { const s = document.querySelectorAll('.setbody .setselect')[${i}]; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(value)}); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const out: string[] = [];
    const checks: boolean[] = [];
    runCommand("space-settings");
    await sleep(2000);
    const before = await look();
    out.push(`before ${before.panel.theme} ${before.panel.bg}, bar and tab follow ${same(before)}`);
    checks.push(same(before) && before.panel.theme === "light");
    await tab(`[...document.querySelectorAll('.setnav button')][1]?.click()`);
    await sleep(500);
    await pick(0, "dark");
    await sleep(900);
    const dark = await look();
    out.push(`Settings tab Dark → tab ${dark.tab.theme}, panel ${dark.panel.theme}, window ${dark.shell.theme} (bar ${dark.barBg}), Preferences ${d.settings().appearance}, system scheme ${nativeTheme.shouldUseDarkColors ? "dark" : "light"}`);
    checks.push(dark.panel.theme === "dark" && same(dark) && d.settings().appearance === "dark" && nativeTheme.shouldUseDarkColors && dark.barBg !== before.barBg);
    await pick(1, "warm");
    await sleep(500);
    await tab(`[...document.querySelectorAll('.setbtns .btn2.primary')].pop()?.click()`);
    await sleep(900);
    const warm = await look();
    out.push(`theme Warm saved → tab ${warm.tab.bg}, panel ${warm.panel.bg} ${warm.panel.accent}, window ${warm.shell.bg} ${warm.shell.accent}`);
    checks.push(warm.panel.bg !== dark.panel.bg && same(warm));
    go("/");
    await ctx.settings.set({ appearance: "light" });
    await sleep(900);
    const light = await look();
    const stored = String(await js(`JSON.parse(localStorage.getItem('panel-appearance')).mode`));
    out.push(`Preferences Light → panel ${light.panel.theme} ${light.panel.bg} (saved ${stored}), tab ${light.tab.theme}, window ${light.shell.theme} ${light.shell.bg}`);
    checks.push(light.panel.theme === "light" && stored === "light" && same(light) && light.panel.bg !== before.panel.bg);
    runCommand("reload");
    await sleep(3000);
    const again = await look();
    out.push(`panel loaded again → panel ${again.panel.theme} ${again.panel.bg}, window ${again.shell.bg}`);
    checks.push(again.panel.theme === "light" && again.panel.bg === light.panel.bg && same(again));
    return { ok: checks.every(Boolean), detail: out.join("; ") };
  }
  if (name === "language") {
    // The language picked in Settings (the panel's General), both ways: the panel, its Settings tab
    // and the client all take it and keep it, in the same document (a reload shows as a flash); a
    // reloaded panel starts in it. Run without `--lang`, which leaves `panel.lang` out.
    const js = (code: string) => panelFrame()?.executeJavaScript(code);
    const find = `[...document.querySelectorAll('select.setselect')].find((s) => [...s.options].map((o) => o.value).join() === 'en,zh')`;
    const pick = (value: string) => js(`(() => { const s = ${find}; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(value)}); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const read = async () => JSON.parse(String(await js(`JSON.stringify({ doc: performance.timeOrigin, html: document.documentElement.lang, select: ${find}?.value ?? null })`))) as { doc: number; html: string; select: string | null };
    const html = { zh: "zh-CN", en: "en" } as const;
    const out: string[] = [];
    const checks: boolean[] = [];
    const start = d.savedLanguage();
    const first = await read();
    out.push(`started on ${start} → panel ${first.html}, client ${d.settings().language}`);
    checks.push(d.settings().language === start && first.html === html[lang()]);
    runCommand("space-settings");
    await sleep(1500);
    const { doc } = await read();
    for (const to of ["en", "zh", "en", "zh"] as const) {
      await pick(to);
      await sleep(1500);
      const now = await read();
      out.push(`${to} → panel ${now.html} (select ${now.select}), client ${lang()}, same document ${now.doc === doc}`);
      checks.push(now.html === html[to] && now.select === to && lang() === to && now.doc === doc);
    }
    // Two picks close together end on the last one, and stay there.
    void pick("en");
    await pick("zh");
    await sleep(1500);
    const quick = await read();
    out.push(`en then zh at once → panel ${quick.html}, client ${lang()}, same document ${quick.doc === doc}`);
    checks.push(quick.html === html.zh && lang() === "zh" && quick.doc === doc);
    // The client's own setting reaches the panel live too.
    await ctx.settings.set({ language: "en" });
    await sleep(900);
    const pushed = await read();
    out.push(`client en → panel ${pushed.html}, client ${lang()}, same document ${pushed.doc === doc}`);
    checks.push(pushed.html === html.en && lang() === "en" && pushed.doc === doc);
    await pick("zh");
    await sleep(900);
    go("/");
    runCommand("reload");
    await sleep(3000);
    const again = await read();
    out.push(`loaded again → panel ${again.html}, client ${lang()}, another document ${again.doc !== doc}`);
    checks.push(again.html === html.zh && lang() === "zh" && again.doc !== doc);
    return { ok: checks.every(Boolean), detail: out.join("; ") };
  }
  if (name === "builtins") return driveBuiltins(d, sp);
  if (name === "inbox") {
    // Unread threads read in the Inbox's tab, as a person does: back on the Panel, the Inbox tile's
    // badge, the bar's, the tray's title and the Dock's count are all 0 at once (not at the next 30 s look).
    const js = (code: string) => within(Promise.resolve(panelFrame()?.executeJavaScript(code)), 4000);
    if ((await js(`!!document.querySelector('.auth-card input[type=password]')`)) === true) {
      await js(`(() => { const i = document.querySelector('.auth-card input[type=password]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'fake'); i.dispatchEvent(new Event('input', { bubbles: true })); setTimeout(() => document.querySelector('.auth-card button[type=submit]').click(), 100); })()`);
      await sleep(3000);
    }
    const tile = `(() => { const t = [...document.querySelectorAll('.page:not([inert]) .tile')].find((e) => e.innerText.split('\\n').some((l) => l.trim() === 'Inbox')); return t ? (t.querySelector('.badge, [class*=badge]')?.textContent ?? '').trim() : 'no tile'; })()`;
    const counts = async () => {
      const live = sp.monitor.live;
      const tray = AppTray.current?.tray;
      return { bar: badgeCount(hub.get().live[sp.conn.id]), tile: String(await js(tile)), tray: tray && platform === "darwin" ? tray.getTitle() : trayModel(ctx).title, dock: totalUnread([live]) };
    };
    runPanel({ page: "home" });
    await sleep(1500);
    const before = await counts();
    await js(`(() => { const t = [...document.querySelectorAll('.page:not([inert]) .tile')].find((e) => e.innerText.split('\\n').some((l) => l.trim() === 'Inbox')); t && t.click(); })()`);
    await sleep(1800);
    const inTab = hub.get().route === `/app/${encodeURIComponent("builtin:inbox")}`;
    const clicked = await pageEval("builtin:inbox", `(() => { const b = [...document.querySelectorAll('.overlay:not(.off) .inbox-pill')].find((e) => e.innerText.includes('Mark all read')); if (!b) return 'no button'; b.click(); return 'clicked'; })()`);
    const at = Date.now();
    await sleep(2500);
    // Back to the Panel, as the bar's Panel tab does.
    go("/");
    await sleep(800);
    const after = await counts();
    const ok = before.bar === 3 && inTab && clicked === "clicked" && after.bar === 0 && (after.tile === "" || after.tile === "0") && after.dock === 0 && !/\d/.test(after.tray);
    return { ok, detail: `before ${JSON.stringify(before)}; Inbox tab ${inTab}; mark all read: ${clicked}; ${Date.now() - at} ms later, on the Panel ${JSON.stringify(after)}` };
  }
  if (name === "maximize") {
    // Windows and Linux: the drawn window buttons show Restore while the window is maximized.
    win!.maximize();
    await sleep(800);
    const label = String(await win!.webContents.executeJavaScript(`document.querySelectorAll('.dk-wincontrols button')[1]?.getAttribute('aria-label') ?? 'none'`));
    return { ok: hub.get().window.maximized && label === t("windowRestore"), detail: `maximized ${hub.get().window.maximized}; middle button "${label}"` };
  }
  if (name === "popups") {
    // An app's own windows: Present (a link with target=_blank on the app's origin) opens a window of
    // the client with its opener; the presenter's Audience window answers its message; a link to
    // another site goes to the browser; a script's window.open without a click opens nothing;
    // fullscreen covers the window; closing the tab closes its windows.
    const app = sp.monitor.apps.find((a) => a.ref === "slides");
    if (!app) return { ok: false, detail: "no slides app" };
    perform(openEntry(app, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
    await sleep(1800);
    const tab = views.tab(sp.conn.id, "app:slides");
    if (!tab) return { ok: false, detail: "no tab" };
    const wc = tab.view.webContents;
    const click = async (w: Electron.WebContents, sel: string) => {
      const r = (await within(w.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`), 3000)) as [number, number] | null | string;
      if (!Array.isArray(r)) return false;
      const [x, y] = [Math.round(r[0]), Math.round(r[1])];
      w.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      w.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
      return true;
    };
    const windows = () => views.popupsOf(sp.conn.id, "app:slides");
    const out: string[] = [];
    // A script's window.open, no click: nothing opens.
    await within(wc.executeJavaScript(`void window.open("present")`), 2000);
    await sleep(800);
    const noGesture = windows().length;
    out.push(`window.open without a click: ${noGesture} windows`);
    // Another site: the browser.
    const sent = sentToBrowser.length;
    await click(wc, "#ext");
    await sleep(900);
    const ext = sentToBrowser.slice(sent).join(" ");
    out.push(`another site: browser ${ext || "none"}, ${windows().length} windows`);
    // Present: a window of the client, with its opener.
    await click(wc, "#present");
    await sleep(1800);
    const presenter = windows()[0];
    const by = presenter ? String(await within(presenter.webContents.executeJavaScript(`document.getElementById("by")?.textContent`), 3000)) : "no window";
    out.push(`Present: ${windows().length} window, opened by ${by}, at ${presenter?.webContents.getURL() ?? ""}, ${presenter ? presenter.getSize().join("×") : ""}`);
    // Audience from the presenter: a second window, and a message there and back.
    let exchange = "no presenter";
    if (presenter) {
      await click(presenter.webContents, "#audience");
      exchange = String(await within(presenter.webContents.executeJavaScript(`window.__exchange`), 6000));
    }
    const two = windows().length;
    out.push(`Audience: ${two} windows, exchange ${exchange}`);
    // Audience again: the window of that name is reused.
    if (presenter) await click(presenter.webContents, "#audience");
    await sleep(900);
    const reused = windows().length;
    out.push(`Audience again: ${reused} windows`);
    // Fullscreen in the tab: the view covers the window; Escape returns.
    await click(wc, "#fs");
    await sleep(1500);
    const [cw, ch] = win!.getContentSize();
    const full = tab.view.getBounds();
    const covered = full.x === 0 && full.y === 0 && full.width === cw && full.height === ch;
    wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    await sleep(1500);
    const back = tab.view.getBounds();
    const returned = back.y > 0;
    out.push(`fullscreen: view ${full.width}×${full.height} at ${full.x},${full.y} of ${cw}×${ch}; after Escape at y ${back.y}`);
    // Closing the tab closes its windows.
    const all = windows();
    views.close(sp.conn.id, "app:slides");
    await sleep(800);
    const closed = all.every((w) => w.isDestroyed());
    out.push(`tab closed: windows closed ${closed}`);
    // A package app on an origin of its own (the owner's Web Slides): its catalogue address on the
    // Space redirects with a ticket to it; Present, a relative target=_blank rel=noopener link there,
    // clicked with real mouse input, opens a window of the client (with no opener), not the browser;
    // a link to another site in its page goes to the browser.
    let decksOk = false;
    const decks = sp.monitor.apps.find((a) => a.ref === "decks");
    if (decks) {
      perform(openEntry(decks, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
      await sleep(2500);
      const dt = views.tab(sp.conn.id, "app:decks");
      const dwc = dt?.view.webContents;
      const at = dwc?.getURL() ?? "";
      const mouse = async (w: Electron.WebContents, sel: string) => {
        const r = (await within(w.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`), 3000)) as [number, number] | null | string;
        if (!Array.isArray(r)) return false;
        if (!w.debugger.isAttached()) w.debugger.attach("1.3");
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await w.debugger.sendCommand("Input.dispatchMouseEvent", { type, x: Math.round(r[0]), y: Math.round(r[1]), button: "left", clickCount: 1 });
        w.debugger.detach();
        return true;
      };
      const before = sentToBrowser.length;
      const clicked = !!dwc && (await mouse(dwc, "#present"));
      await sleep(1800);
      const dw = views.popupsOf(sp.conn.id, "app:decks");
      const shown = dw[0] ? String(await within(dw[0].webContents.executeJavaScript(`document.getElementById("presenting") ? "presenting, opener " + document.getElementById("by").textContent : document.title`), 3000)) : "no window";
      const handed = sentToBrowser.slice(before);
      const appOrigin = origin(at) ?? "";
      out.push(`own origin: tab at ${appOrigin} opened at ${origin(sp.conn.url)}, origins ${dt?.origins.join(" ")}; Present (mouse ${clicked}): ${dw.length} window at ${dw[0]?.webContents.getURL() ?? ""}, ${shown}, browser ${handed.join(" ") || "none"}`);
      const awayFrom = sentToBrowser.length;
      if (dwc) await mouse(dwc, "#away");
      await sleep(900);
      const away = sentToBrowser.slice(awayFrom).join(" ");
      out.push(`Elsewhere: browser ${away || "none"}, tab at ${origin(dwc?.getURL() ?? "")}`);
      decksOk = !!dt && !sameOrigin(at, sp.conn.url) && !!dt.origins.find((x) => sameOrigin(x, at)) && clicked && dw.length === 1 && dw[0]!.webContents.getURL() === `${appOrigin}/present/d1/` && shown === "presenting, opener none" && handed.length === 0 && away.includes("example.com/decks") && sameOrigin(dwc!.getURL(), at);
      views.close(sp.conn.id, "app:decks");
    } else out.push("no decks app");
    const ok = noGesture === 0 && ext.includes("example.com/slides") && by === "the deck" && two === 2 && exchange === "pong:opener" && reused === 2 && covered && returned && closed && decksOk;
    return { ok, detail: out.join("; ") };
  }
  if (name === "downloads" || name.startsWith("downloads-")) return driveDownloads(d, name, sp);
  if (name === "flicker" || name === "flicker-settings") {
    // Every change of page recorded frame by frame as the system draws the window (src/main/drive/flicker.ts).
    const how = { slow: process.env.AI_SPACE_FLICKER_SLOW === "1", theme: flags.theme ?? "light" };
    const kept = process.env.AI_SPACE_FLICKER_OUT ? { out: process.env.AI_SPACE_FLICKER_OUT } : {};
    const r = name === "flicker-settings" ? await driveSettingsFlicker({ win: win!, page: () => views.shellPage(sp.conn.id), view: () => webContents.getAllWebContents().find((x) => isSettingsUrl(x.getURL())), run: (c) => runCommand(c), ...kept }, how) : await driveFlicker(
      {
        win: win!,
        panelFrame,
        route: () => hub.get().route,
        go,
        tabs: () => views.list(d.selected()),
        tabWc: (id) => views.tab(sp.conn.id, id)?.view.webContents,
        openApp: (ref) => {
          const entry = sp.monitor.apps.find((a) => a.ref === ref);
          if (entry) perform(openEntry(entry, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
        },
        library: () => runCommand("home"),
        bar: 44,
        log: say,
        ...kept,
      },
      how,
    );
    if (process.env.AI_SPACE_FLICKER_JSON) await writeFile(process.env.AI_SPACE_FLICKER_JSON, JSON.stringify(r.transitions.map((t) => ({ label: t.label, flashes: t.flashes, settledMs: t.settledMs, frames: t.frames.map((f) => `${Math.round(f.t)}:${f.verdict}:${f.dPrev.toFixed(1)}/${f.dFinal.toFixed(1)}/${f.flatness.toFixed(1)}`) }))));
    return { ok: r.ok, detail: r.detail };
  }
  if (name === "bar-tint") {
    // How far the bar is behind an app that changes its own colours, frame by frame (src/main/drive/bar-tint.ts).
    const open = (ref: string) => {
      const entry = sp.monitor.apps.find((a) => a.ref === ref);
      if (entry) perform(openEntry(entry, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
    };
    return driveBarTint({
      win: win!,
      tabs: () => views.list(d.selected()),
      tabWc: (id) => views.tab(sp.conn.id, id)?.view.webContents,
      openApp: open,
      go,
      appearance: async (mode) => {
        // As the system's own theme turning would (a --theme flag holds the client's theme otherwise).
        nativeTheme.themeSource = mode;
        await ctx.settings.set({ appearance: mode });
      },
      log: say,
    });
  }
  if (name === "screens") {
    // The Panel tab and the panel's row: the library left of home, then the screens. The menu's
    // Previous/Next Page, the arrows and a swipe move along it, the library included; the menu's
    // Library and New Screen, Escape in the library, the bar's Panel from the library and from a tab.
    const js = (code: string) => panelFrame()?.executeJavaScript(code);
    const shell = (code: string) => win!.webContents.executeJavaScript(code);
    const where = async () => {
      const page = String(await js(`document.documentElement.dataset.panelPage`));
      const bar = String(await shell(`[document.querySelector('.dk-tab-lib') ? 'library tab' : '', document.querySelector('.dk-tab-home.on') ? 'panel' : '', document.querySelector('.dk-pages, .dk-page') ? 'dots' : ''].filter(Boolean).join(' ')`));
      return `${page} [${bar}]`;
    };
    const edges = async () => String(await js(`['left', 'right'].filter((s) => document.querySelector('.page:not([inert]) .edge.' + s)).join(',') || 'none'`));
    const out: string[] = [];
    const step = async (label: string, run: () => unknown, wait = 700) => {
      await run();
      await sleep(wait);
      const w = await where();
      out.push(`${label}: ${w}`);
      return w;
    };
    const key = (k: string) => () => js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', bubbles: true }))`);
    // A two-finger swipe to the right (wheel deltas to the left) goes to the previous page; to the left, the next.
    const wheel = (dx: number) => () => js(`(async () => { for (let i = 0; i < 12; i++) { document.querySelector('.page:not([inert]) .shell').dispatchEvent(new WheelEvent('wheel', { deltaX: ${dx}, deltaY: 0, bubbles: true })); await new Promise((r) => setTimeout(r, 16)); } })()`);
    // The Panel tab is a plain tab: nothing opens under it; and the bar has no Settings button.
    const under = async () => String(await shell(`(() => { const b = document.querySelector('.dk-tab-home .dk-tab-main'); return [b?.hasAttribute('aria-haspopup') ? 'popup' : '', b?.hasAttribute('aria-expanded') ? 'expanded' : '', document.querySelector('.dk-settings-btn') ? 'gear' : ''].filter(Boolean).join(',') || 'plain'; })()`));
    const chrome = String(await js(`[document.querySelector('.dock') ? 'dock' : '', document.querySelector('.screens-hint') ? 'hint' : ''].filter(Boolean).join(',') || 'none'`));
    out.push(`panel's own dock, hint at home: ${chrome}`);
    const homeEdges = await edges();
    out.push(`edges at home: ${homeEdges}`);
    const plain = await under();
    out.push(`the Panel tab: ${plain}`);
    const start = await where();
    out.push(`start: ${start}`);
    const next = await step("Next Page", () => runCommand("next-page"));
    const end = await step("Next Page at the last", () => runCommand("next-page"));
    const prev = await step("Previous Page", () => runCommand("previous-page"));
    const lib = await step("Previous Page at home", () => runCommand("previous-page"), 1200);
    const libEdges = await edges();
    out.push(`edges in the library: ${libEdges}`);
    const libEnd = await step("Previous Page in the library", () => runCommand("previous-page"));
    const fromLib = await step("Next Page in the library", () => runCommand("next-page"), 1200);
    const keyLib = await step("← at home", key("ArrowLeft"), 1200);
    const keyHome = await step("→ in the library", key("ArrowRight"), 1200);
    const swipeLib = await step("swipe right at home", wheel(-25), 1200);
    const swipeHome = await step("swipe left in the library", wheel(25), 1200);
    const lib2 = await step("Library (menu)", () => runCommand("home"), 1200);
    const back = await step("bar's Panel in the library", () => shell(`document.querySelector('.dk-tab-home .dk-tab-main').click()`), 1200);
    const again = await step("bar's Panel with a screen in front", () => shell(`document.querySelector('.dk-tab-home .dk-tab-main').click()`));
    const next2 = await step("Next Page", () => runCommand("next-page"));
    const swipeBack = await step("swipe right", wheel(-25));
    const swipeNext = await step("swipe left", wheel(25));
    await step("Library (menu) from screen 2", () => runCommand("home"), 1200);
    const esc = await step("Escape in the library", key("Escape"), 1200);
    const made = await step("New Screen (menu)", () => runCommand("new-screen"), 1200);
    // An app's tab in front: the Panel tab is not marked; the bar's Panel brings the Panel back, at the screen it showed.
    const sp2 = spaces.get(d.selected())!;
    const entry = sp2.monitor.apps.find((a) => a.ref === "notes");
    if (entry) perform(openEntry(entry, { space: sp2.conn.url, lang: lang(), apps: sp2.monitor.apps }), sp2.conn.id);
    const inTab = await step("an app's tab", () => undefined, 1500);
    const fromTabPanel = await step("bar's Panel from the tab", () => shell(`document.querySelector('.dk-tab-home .dk-tab-main').click()`), 1200);
    const routeAfterPanel = hub.get().route;
    if (entry) perform(openEntry(entry, { space: sp2.conn.url, lang: lang(), apps: sp2.monitor.apps }), sp2.conn.id);
    await sleep(1200);
    const fromTab = await step("Library (menu) from the tab", () => runCommand("home"), 1500);
    const ok =
      chrome === "none" &&
      homeEdges === "left,right" &&
      plain === "plain" &&
      start === "0 [panel]" &&
      next === "1 [panel]" &&
      end === next &&
      prev === start &&
      lib === "library [panel]" &&
      libEdges === "right" &&
      libEnd === lib &&
      fromLib === start &&
      keyLib === lib &&
      keyHome === start &&
      swipeLib === lib &&
      swipeHome === start &&
      lib2 === lib &&
      back === start &&
      again === start &&
      next2 === next &&
      swipeBack === start &&
      swipeNext === next &&
      esc === next &&
      made === "2 [panel]" &&
      /\[\]$/.test(inTab) &&
      fromTabPanel === "2 [panel]" &&
      routeAfterPanel === "/" &&
      fromTab === lib;
    return { ok, detail: out.join("; ") };
  }
  return { ok: false, detail: "unknown flow" };
}
