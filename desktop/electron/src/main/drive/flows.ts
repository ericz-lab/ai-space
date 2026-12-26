/**
 * The window's driven flows (`--drive=<flow>` in a hidden `--screenshot` run; dev/screenshots.ts runs
 * them, docs/electron-desktop.md#testing): each one done in the window as a person would, against the
 * fake Space, whose panel is the new shell, returning what it found; the picture is taken after it
 * (src/main/drive/screenshot.ts). The longer ones have files of their own: shell.ts, builtins.ts, popups.ts,
 * downloads.ts, look.ts, and the recorders flicker.ts, flicker-settings.ts, bar-tint.ts, preview.ts.
 */
import { screen } from "electron";
import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { badgeCount } from "../../shared/live.ts";
import { totalUnread } from "../../shared/notifications.ts";
import { previewViews } from "../features/preview.ts";
import { AppTray } from "../tray.ts";
import { trayModel } from "../tray-menu.ts";
import { driveBarTint } from "./bar-tint.ts";
import { driveBuiltins } from "./builtins.ts";
import { driveDownloads } from "./downloads.ts";
import { driveFlicker } from "./flicker.ts";
import { driveSettingsFlicker } from "./flicker-settings.ts";
import { cdpClick, cdpKey, contentsCount, type DriveDeps, type Found, shellOf, sleep, within } from "./helpers.ts";
import { driveLanguage, driveTheme } from "./look.ts";
import { drivePopups } from "./popups.ts";
import { drivePreview } from "./preview.ts";
import { driveShell } from "./shell.ts";
import { driveSettingsAlone } from "./settings.ts";

/** A developer flow, run in the window as a person would (`--drive`), with what it found. */
export async function drive(d: DriveDeps, name: string): Promise<Found> {
  const { ctx, flags, platform, hub, spaces, runCommand, t, panelHash, panelFrame } = d;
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
  if (name === "shell" || name.startsWith("shell-")) return driveShell(d, name, sp);
  if (name === "older") {
    // A Server from before the shell: the panel this client carries, with its tiles, and an app's tab.
    const text = async () => String((await panelFrame()?.executeJavaScript("document.body.innerText").catch(() => "")) ?? "");
    for (let i = 0; i < 100 && !(await text()).includes("Notes"); i++) await sleep(100);
    const tiles = Number(await panelFrame()?.executeJavaScript("document.querySelectorAll('.tile').length"));
    d.openKey("app:notes");
    await sleep(1500);
    const tab = hub.get().route;
    d.go("/");
    return { ok: tiles > 3 && tab === "/app/app%3Anotes" && !d.views.shellPage(sp.conn.id), detail: `its panel has ${tiles} tiles; Notes at ${tab}` };
  }
  if (name === "maximize") {
    // Windows and Linux: the drawn window buttons show Restore while the window is maximized.
    win!.maximize();
    await sleep(800);
    const label = String(await win!.webContents.executeJavaScript(`document.querySelectorAll('.dk-wincontrols button')[1]?.getAttribute('aria-label') ?? 'none'`));
    return { ok: hub.get().window.maximized && label === t("windowRestore"), detail: `maximized ${hub.get().window.maximized}; middle button "${label}"` };
  }
  // The Develop page's Preview against a real Space and a local page (src/main/drive/preview.ts).
  if (name === "preview" && previewViews)
    return drivePreview({ win: win!, conn: sp.conn.id, views: previewViews, panelFrame, panelHash: (h) => panelHash(sp.conn.id, h), click: cdpClick, key: cdpKey, scale: screen.getDisplayMatching(win!.getBounds()).scaleFactor, out: dirname(flags.screenshot ?? ".") });
  const { page, js, hash, until, at, app, tabOf, link } = shellOf(d, sp);
  if (!(await until(async () => (await js("!!document.querySelector('.sh-sheet')")) === true, 10_000))) return { ok: false, detail: "the shell did not show" };
  if (name === "timing") {
    // A click on a built-in → the first frame that shows its page, first open and again: the animation
    // frame in which the shell first holds the page in front (it is drawn right after).
    const out: string[] = [];
    let worst = 0;
    // The start settles first.
    await sleep(3000);
    // The view of the client's own settings is made once, the first time Settings shows.
    let contents = contentsCount();
    for (const [b, from] of [["inbox", ".sh-foot-item[href='#/inbox']"], ["settings", ".sh-foot-item[href='#/settings']"], ["terminal", ".sh-tile-main[href='#/tool/terminal']"]] as const) {
      for (const round of ["first", "again"]) {
        runCommand("home");
        await at("/all");
        await sleep(1200);
        await js(`(() => { window.__shownAt = 0; document.querySelector(${JSON.stringify(from)})?.scrollIntoView({ block: "center" }); const look = () => { const o = document.querySelector('.sh-tool.${b}:not([hidden])'); if (o && o.innerText.trim().length > 10) window.__shownAt = performance.timeOrigin + performance.now(); else requestAnimationFrame(look); }; requestAnimationFrame(look); })()`);
        const t0 = Date.now();
        await cdpClick(page()!, from);
        let shown = 0;
        while (!shown && Date.now() - t0 < 5000) {
          shown = Number(await js("window.__shownAt")) || 0;
          if (!shown) await sleep(5);
        }
        const ms = shown ? Math.round(shown - t0) : 9999;
        worst = Math.max(worst, ms);
        await sleep(800);
        if (b === "settings" && round === "first") contents = contentsCount();
        const asked = Number(await js(`performance.getEntriesByType('resource').filter((e) => performance.timeOrigin + e.startTime >= ${t0}).length`));
        out.push(`${b} ${round}: ${ms} ms, at ${hash()}, requests ${asked}`);
      }
    }
    const made = contentsCount() - contents;
    return { ok: worst <= 100 && made === 0, detail: `${out.join("; ")}; new pages ${made}` };
  }
  if (name === "terminal") {
    // A session in the Terminal: typing, the echo; it stays while another place is in front; a reload draws the page anew.
    runCommand("terminal");
    await until(async () => (await js("!!document.querySelector('.term .term-new')")) === true);
    const wc = page()!;
    await cdpClick(wc, ".term .term-new");
    const open = await until(async () => (await js("!!document.querySelector('.term-tab.open') && !!document.querySelector('.xterm-helper-textarea')")) === true);
    const type = async (text: string) => {
      wc.debugger.attach("1.3");
      await wc.debugger.sendCommand("Input.insertText", { text });
      wc.debugger.detach();
    };
    const screenText = async () => String(await js("[...document.querySelectorAll('.xterm-rows')].map((r) => r.innerText).join('\\n')"));
    await cdpClick(wc, ".xterm-screen");
    await type("echo hello-desktop");
    const echoed = await until(async () => (await screenText()).includes("echo hello-desktop"));
    await js("document.querySelector('.term-tab.open').dataset.driveKept = '1'");
    runCommand("home");
    await at("/all");
    await sleep(500);
    runCommand("terminal");
    await at("/tool/terminal");
    await type(" again");
    const kept = (await js("!!document.querySelector('.term-tab.open[data-drive-kept]')")) === true && (await until(async () => (await screenText()).includes("hello-desktop again")));
    runCommand("reload");
    await sleep(1500);
    const anew = await until(async () => (await js("!!document.querySelector('.term .term-new') && !document.querySelector('[data-drive-kept]')")) === true);
    return { ok: open && echoed && kept && anew && hash() === "/tool/terminal", detail: `session open ${open}; echo on screen ${echoed}; kept while away ${kept}; there after a reload ${anew} at ${hash()}` };
  }
  if (name === "direct-local") {
    // A Space on this computer (the fake with `local`): the app's page comes from its loopback address, inside
    // the shell and in a tab of its own, and that origin gets the microphone in both (with --fake-media).
    const MIC = "navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => (s.getTracks().forEach((t) => t.stop()), 'granted'), (e) => e.name)";
    const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+\//;
    const direct = (u: string) => LOOPBACK.test(u) && new URL(u).origin !== new URL(sp.conn.url).origin;
    // Its tab first, by a link to it in the shell's page.
    await until(() => sp.monitor.apps.some((a) => a.ref === "clock" && LOOPBACK.test(a.link ?? "")));
    await link(sp.monitor.apps.find((a) => a.ref === "clock")?.link ?? "");
    const tab = await tabOf("clock");
    const beside = { at: tab?.getURL() ?? "", mic: String(await within(tab?.executeJavaScript(MIC, true) ?? Promise.resolve("no page"), 5000)) };
    const frame = await app("clock");
    const inside = { at: frame?.url ?? "", mic: String(await within(frame?.executeJavaScript(MIC, true) ?? Promise.resolve("no page"), 5000)) };
    return { ok: [inside, beside].every((x) => direct(x.at) && x.mic === "granted"), detail: `inside the shell ${JSON.stringify(inside)}; its own tab ${JSON.stringify(beside)}` };
  }
  if (name === "voice") {
    // The microphone in the box of a new conversation: this origin's permission, its socket, the words in the box.
    const mic = ".develop-mic";
    await until(async () => (await js(`!!document.querySelector('${mic}')`)) === true);
    await cdpClick(page()!, mic);
    const live = await until(async () => (await js(`document.querySelector('${mic}').getAttribute('aria-pressed')`)) === "true");
    await sleep(2000);
    await cdpClick(page()!, mic);
    const box = async () => String(await js("[...document.querySelectorAll('textarea')].map((e) => e.value).join(' ')"));
    const heard = await until(async () => Number(/Heard (\d+) bytes/.exec(await box())?.[1] ?? 0) > 0);
    return { ok: live && heard, detail: `recording ${live}; the box "${await box()}"` };
  }
  if (name === "theme") return driveTheme(d, sp);
  if (name === "language") return driveLanguage(d, sp);
  if (name === "builtins") return driveBuiltins(d, sp);
  if (name === "inbox") {
    // Unread threads read in the Inbox, as a person does: the rail's count, the client's own, the
    // tray's title and the Dock's are all 0 at once (not at the next 30 s look).
    const counts = async () => {
      const tray = AppTray.current?.tray;
      return { client: badgeCount(hub.get().live[sp.conn.id]), rail: Number(await js("document.querySelector('.sh-foot-item[href=\"#/inbox\"] b')?.textContent ?? 0")), tray: tray && platform === "darwin" ? tray.getTitle() : trayModel(ctx).title, dock: totalUnread([sp.monitor.live]) };
    };
    await until(async () => (await counts()).rail > 0);
    const before = await counts();
    await cdpClick(page()!, '.sh-foot-item[href="#/inbox"]');
    const all = ".sh-tool.inbox .inbox-pill";
    await at("/inbox");
    await until(async () => (await js(`!!document.querySelector('${all}')`)) === true);
    const button = (await js(`(() => { const b = [...document.querySelectorAll('${all}')].find((e) => e.innerText.includes('Mark all read')); const r = b?.getBoundingClientRect(); return r ? [r.x + r.width / 2, r.y + r.height / 2] : null; })()`)) as [number, number] | null;
    if (!Array.isArray(button)) return { ok: false, detail: "no Mark all read" };
    await cdpClick(page()!, button);
    const since = Date.now();
    const none = (c: Awaited<ReturnType<typeof counts>>) => c.client === 0 && c.rail === 0 && c.dock === 0 && !/\d/.test(c.tray);
    await until(async () => none(await counts()), 5000);
    const after = await counts();
    return { ok: before.client === 3 && before.rail === 3 && none(after), detail: `before ${JSON.stringify(before)}; ${Date.now() - since} ms after Mark all read ${JSON.stringify(after)}` };
  }
  if (name === "popups") return drivePopups(d, sp);
  if (name === "downloads" || name.startsWith("downloads-")) return driveDownloads(d, name, sp);
  if (name === "flicker" || name === "flicker-settings") {
    // Every change of page recorded frame by frame as the system draws the window (src/main/drive/flicker.ts).
    const how = { slow: process.env.AI_SPACE_FLICKER_SLOW === "1", theme: flags.theme ?? "light" };
    const kept = process.env.AI_SPACE_FLICKER_OUT ? { out: process.env.AI_SPACE_FLICKER_OUT } : {};
    const r = await (name === "flicker" ? driveFlicker : driveSettingsFlicker)(d, sp, { ...how, ...kept });
    if (process.env.AI_SPACE_FLICKER_JSON) await writeFile(process.env.AI_SPACE_FLICKER_JSON, JSON.stringify(r.transitions.map((t) => ({ label: t.label, flashes: t.flashes, settledMs: t.settledMs, frames: t.frames.map((f) => `${Math.round(f.t)}:${f.verdict}:${f.dPrev.toFixed(1)}/${f.dFinal.toFixed(1)}/${f.flatness.toFixed(1)}`) }))));
    return { ok: r.ok, detail: r.detail };
  }
  if (name === "bar-tint") return driveBarTint(d, sp);
  return { ok: false, detail: "unknown flow" };
}
