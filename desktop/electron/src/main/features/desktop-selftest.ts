/**
 * The desktop self-test (dev/desktop-selftest.ts runs it; only with `AI_SPACE_DEV_DRIVE=1` and
 * `--desktop-selftest`, against the fake Space, in a throwaway `--user-data`): the two features that
 * must work on every system, checked in the running client as far as a program can.
 *
 * - **The floating ball's window**: shown, always on top, not focusable, not focused, the app not
 *   made active, inside its display's work area; then its native properties, read by the harness
 *   with the system's own tools (cue `native`).
 * - **The dial through the page's own events** (`sendInputEvent`): the pointer resting on the ball
 *   opens it, the real pointer being elsewhere closes it, and the page's hit test lets clicks through
 *   outside the ball (forwarding; on Linux the input shape is the circle).
 * - **The dial and click-through with the real pointer** where the harness can move it (X11 through
 *   XTest, Windows through SendInput): hover opens it, away closes it, a click on the ball's
 *   transparent corner reaches a window under it and a click on the ball does not.
 * - **A spoken note from a real key**: the harness holds the note's key (X11: XTest Right Alt,
 *   Windows: SendInput Right Alt, and again as AltGr's Left Ctrl + Right Alt; Wayland: the portal's
 *   shortcut through the real xdg-desktop-portal; macOS: no Accessibility in a test run, so the key
 *   is fed to the hook's rules), the WAV plays as the microphone, and the harness checks that the
 *   fake Space got the note, in Orders.
 *
 * The protocol: `[desktop] ok|fail <check>: <what it found>` on standard output, and each cue a
 * POST of `<json>` to `$AI_SPACE_SELFTEST_CUES/cue/<name>`, answered with `{"done":true}` or
 * `{"skip":"<why>"}` once the harness has done it.
 */
import { app, BrowserWindow, screen } from "electron";
import { HOOK_CODE, type HoldKeyId } from "../../shared/hold-key.ts";
import type { Feature } from "../ctx.ts";
import { desktopSelftest, selftestHooks } from "../drive/selftest-hooks.ts";
import { holdPlace } from "../overlay-window.ts";
import { isWaylandSession } from "../../shared/linux-session.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const say = (ok: boolean, name: string, detail: string) => {
  if (!ok) failed = true;
  console.log(`[desktop] ${ok ? "ok" : "fail"} ${name}: ${detail}`);
};
const until = async (ok: () => boolean, ms: number) => {
  for (let t = 0; t < ms && !ok(); t += 50) await sleep(50);
  return ok();
};

/**
 * A cue to the harness and its answer (`{ skip }` when it cannot do that here, `{ timeout }` when it
 * does not answer): a POST to the harness's own loopback address (`AI_SPACE_SELFTEST_CUES`), which
 * answers once it has done it. Not the standard streams: Electron's main process reads no standard
 * input on Windows.
 */
async function cue(name: string, data: Record<string, unknown>, ms = 30_000): Promise<Record<string, unknown>> {
  const base = process.env.AI_SPACE_SELFTEST_CUES;
  console.log(`[desktop] cue ${name} ${JSON.stringify(data)}`);
  if (!base) return { skip: "no harness (AI_SPACE_SELFTEST_CUES)" };
  try {
    const r = await fetch(`${base}/cue/${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data), signal: AbortSignal.timeout(ms) });
    return (await r.json()) as Record<string, unknown>;
  } catch (e) {
    console.log(`[desktop] cue ${name}: no answer (${(e as Error).message})`);
    return { timeout: true };
  }
}

export const desktopSelftestFeature: Feature = {
  name: "desktopSelftest",
  register(ctx) {
    if (!desktopSelftest()) return;
    app.whenReady().then(() => setTimeout(() => void run(ctx.platform, () => ctx.spaces.selected()?.monitor.status.kind, (ctx.settings.feature("voice") as { notesKey?: HoldKeyId } | undefined)?.notesKey), 500));
  },
};

async function run(platform: string, status: () => string | undefined, notesKey: HoldKeyId | undefined): Promise<void> {
  try {
    say(await until(() => status() === "ready", 20_000), "the fake Space", `status ${status()}`);
    const ball = selftestHooks.ball;
    const voice = selftestHooks.voice;
    const shown = await until(() => !!ball?.win()?.isVisible(), 15_000);
    const win = ball?.win();
    if (!ball || !win || !shown) {
      say(false, "ball window", "not shown");
      return;
    }
    // The real pointer parked away from the ball (where the harness can move it), so the dial starts closed.
    {
      const d = screen.getDisplayMatching(win.getBounds()).workArea;
      await cue("pointer", { x: d.x + 10, y: d.y + d.height - 10, scale: 1 });
    }
    await until(() => !ball.state().open, 3000);
    await sleep(1200);

    // 1. The window as Electron reports it.
    const b = win.getBounds();
    const display = screen.getDisplayMatching(b);
    const wa = display.workArea;
    const inside = b.x >= wa.x && b.y >= wa.y && b.x + b.width <= wa.x + wa.width && b.y + b.height <= wa.y + wa.height;
    const focused = BrowserWindow.getFocusedWindow();
    if (process.platform === "linux" && isWaylandSession(process.env))
      say(process.argv.includes("--ozone-platform=x11"), "in a Wayland session the client moved itself to XWayland", `pid ${process.pid}, argv ${process.argv.filter((a) => a.startsWith("--ozone")).join(" ") || "(no ozone switch)"}`);
    say(win.isAlwaysOnTop(), "ball always on top", `isAlwaysOnTop ${win.isAlwaysOnTop()}`);
    say(!win.isFocusable(), "ball never focusable", `isFocusable ${win.isFocusable()}`);
    say(!win.isFocused() && focused === null, "ball took no focus", `ball focused ${win.isFocused()}, the app's focused window ${focused ? focused.webContents.getURL().slice(0, 50) : "none"}`);
    const origin = ball.state().origin;
    say(Math.abs(b.x + b.width / 2 - (origin.x + 26)) <= 2 && Math.abs(b.y + b.height / 2 - (origin.y + 26)) <= 2, "ball at its own place", `window centre ${b.x + b.width / 2},${b.y + b.height / 2}; the ball's place ${origin.x},${origin.y} (+26)`);
    say(inside, "ball inside its display's work area", `bounds ${b.x},${b.y} ${b.width}x${b.height}; display ${display.id} (${screen.getAllDisplays().length} in all) work area ${wa.x},${wa.y} ${wa.width}x${wa.height}, scale ${display.scaleFactor}`);
    const handle = win.getNativeWindowHandle();
    const id = platform === "linux" ? handle.readUInt32LE(0) : platform === "win32" ? Number(handle.length >= 8 ? handle.readBigUInt64LE(0) : handle.readUInt32LE(0)) : 0;

    // 2. Its native properties, read by the harness with the system's tools.
    await cue("native", { pid: process.pid, window: id, bounds: b, scale: display.scaleFactor });

    // 3. The dial through the page's own events.
    const wc = win.webContents;
    const half = b.width / 2;
    wc.sendInputEvent({ type: "mouseEnter", x: Math.round(half), y: Math.round(half) });
    wc.sendInputEvent({ type: "mouseMove", x: Math.round(half), y: Math.round(half) });
    const opened = await until(() => ball.state().open, 3000);
    say(opened, "dial opens on the page's hover", `open ${ball.state().open}, window ${JSON.stringify(win.getBounds())}`);
    // The real pointer is elsewhere: the main process sees it outside the rim and closes the dial.
    const away = !isOver(win);
    if (away) say(await until(() => !ball.state().open, 3000), "dial closes when the pointer is away", `open ${ball.state().open}`);
    else console.log("[desktop] note: the real pointer is over the dial; its closing is not checked here");
    await until(() => !ball.state().open, 3000);
    if (platform === "linux") {
      const shape = ball.state().shape ?? [];
      const w = shape.length ? Math.max(...shape.map((r) => r.x + r.width)) - Math.min(...shape.map((r) => r.x)) : 0;
      say(shape.length > 0 && w >= 52 && w <= 60, "clicks through outside the ball (input shape)", `${shape.length} strips, ${w} px wide, in a ${win.getBounds().width} px window`);
    } else {
      // The page's move, sent again until its hit test answers. On the macOS runner the ball, just
      // shrunk back from the dial, answered late or not at all: 4 moves over 0.9 s before an answer on
      // one run, 12 over 3 s and none on others, though each reached the page's widget. Chromium hands a
      // page its mouse moves with its next frame, so the likely cause is a window that drew no frame
      // then: each move also asks for a repaint, and the answer is waited for up to 8 s.
      const moveUntil = async (x: number, y: number, ok: () => boolean) => {
        for (let t = 0; t < 8000 && !ok(); t += 250) {
          wc.sendInputEvent({ type: "mouseMove", x, y });
          wc.invalidate();
          await until(ok, 250);
        }
        return ok();
      };
      let moves = 0;
      const counted = (_e: unknown, input: { type: string }) => void (input.type === "mouseMove" && moves++);
      wc.on("input-event", counted);
      // What the page itself sees (its main world, where its own listeners are): for a failure's detail.
      const page = (js: string) => Promise.race([wc.executeJavaScript(js).catch((e: Error) => `error ${e.message}`), sleep(2000).then(() => "no answer in 2 s")]);
      await page("window.__selftestMoves = []; document.addEventListener('mousemove', (e) => window.__selftestMoves.push([e.clientX, e.clientY, e.buttons]), true); 1");
      const sent = Math.round(performance.now());
      const through = await moveUntil(1, 1, () => ball.state().through === true);
      wc.off("input-event", counted);
      const seen = through ? "" : String(await page("JSON.stringify({ moves: (window.__selftestMoves || []).slice(0, 4), count: (window.__selftestMoves || []).length, viewport: [innerWidth, innerHeight], visibility: document.visibilityState })"));
      const backFrom = Math.round(performance.now());
      const back = await moveUntil(Math.round(half), Math.round(half), () => ball.state().through === false);
      say(through && back, "clicks through outside the ball (the page's hit test)", `corner → through ${through}; ball → takes the pointer ${back}; window ${JSON.stringify(win.getBounds())}, open ${ball.state().open}; moves to the corner from ${sent}: ${moves} delivered, to the ball from ${backFrom}; the page's answers ${ball.state().passes.join(", ")}${seen ? `; the page saw ${seen}, crashed ${wc.isCrashed()}` : ""}`);
      await until(() => !ball.state().open, 3000);
    }

    // 4. The real pointer, where the harness can move it.
    const c = win.getBounds();
    const center = { x: c.x + c.width / 2, y: c.y + c.height / 2 };
    const hover = await cue("pointer", { x: Math.round(center.x), y: Math.round(center.y), scale: display.scaleFactor });
    if (hover.skip) console.log(`[desktop] skipped the real pointer: ${String(hover.skip)}`);
    else {
      say(await until(() => ball.state().open, 3000), "the real pointer on the ball opens the dial", `open ${ball.state().open}`);
      await cue("pointer", { x: Math.round(center.x - 400), y: Math.round(center.y + 200), scale: display.scaleFactor });
      say(await until(() => !ball.state().open, 3000), "the real pointer away closes the dial", `open ${ball.state().open}`);
      await clickThrough(win, display.scaleFactor);
    }

    // 5. A spoken note from a real key.
    const key = notesKey ?? (platform === "darwin" ? "rightOption" : "rightAlt");
    const mechanism = voice?.mechanism() ?? "none";
    const notes = mechanism === "portal" ? [{ cue: "portal-hold", data: { id: "ai-space-note", ms: 1500 } }] : [{ cue: "key-hold", data: { key, ms: 1500 } }, ...(platform === "win32" ? [{ cue: "key-hold-altgr", data: { key, ms: 1500 } }] : [])];
    for (const n of notes) {
      const r = await cue(n.cue, { ...n.data, mechanism }, 40_000);
      if (r.skip) {
        // No real key here (macOS without Accessibility in a test run): the hook's rules get it instead.
        console.log(`[desktop] ${n.cue}: ${String(r.skip)}; the key is fed to the hook's rules`);
        // Held until the microphone is open, then 1.5 s more: on a slow runner the start alone took
        // most of a fixed hold, and the note came out empty.
        voice?.feed(HOOK_CODE[key], true);
        if (!(await until(() => !!voice?.listening(), 15_000))) console.log(`[desktop] the microphone did not open in 15 s (${voice?.busy()})`);
        await sleep(1500);
        voice?.feed(HOOK_CODE[key], false);
      }
      await until(() => voice?.busy() !== "idle", 2000);
      const done = await until(() => voice?.busy() === "idle", 25_000);
      await sleep(400);
      console.log(`[desktop] note via ${n.cue} (${mechanism}${r.skip ? ", fed" : ""}): flow ${done ? "finished" : `still ${voice?.busy()}`}`);
      await cue("note-check", { via: n.cue });
    }
  } catch (e) {
    say(false, "self-test", (e as Error).stack ?? String(e));
  } finally {
    console.log(`[desktop] done ${failed ? "fail" : "ok"}`);
    setTimeout(() => app.exit(failed ? 1 : 0), 300);
  }
}

const isOver = (win: BrowserWindow) => {
  const p = screen.getCursorScreenPoint();
  const b = win.getBounds();
  return p.x >= b.x && p.y >= b.y && p.x < b.x + b.width && p.y < b.y + b.height;
};

/**
 * A window of this client under the ball, whose page counts the clicks it gets: a real click on the
 * ball's transparent corner must reach it, a click on the ball must not. Where a window manager keeps
 * windows above, the probe is an ordinary window (focusable, so the window manager manages it), shown
 * and raised after the ball: the ball must still be above it, as it must be above any window a person
 * brings to the front.
 */
async function clickThrough(first: BrowserWindow, scale: number): Promise<void> {
  const b = first.getBounds();
  const wm = (await cue("wm", {})).wm !== false;
  // With no window manager that keeps a window above (a bare X server; weston's XWayland) nothing keeps the ball above another window: the probe then
  // covers only the ball's corner, so a click on the ball's middle still tests the ball's own input.
  const under = wm ? { x: b.x - 40, y: b.y - 40, width: b.width + 80, height: b.height + 80 } : { x: b.x - 40, y: b.y - 40, width: 50, height: 50 };
  const probe = new BrowserWindow({ ...under, show: false, frame: false, focusable: wm, skipTaskbar: true, backgroundColor: "#336699", webPreferences: { sandbox: true, contextIsolation: true } });
  await probe.loadURL("data:text/html,<body style='margin:0;height:100vh;background:%23369'><script>window.clicks=[];addEventListener('mousedown',e=>clicks.push([e.screenX,e.screenY]))</script></body>");
  if (wm) {
    // Brought to the front after the ball, as a person's window would be.
    probe.show();
    probe.moveTop();
    probe.focus();
  } else probe.showInactive();
  // A window manager may have placed it itself.
  holdPlace(probe, under);
  await sleep(1700);
  if (!wm) {
    // A bare X server stacks the newest window first (and Electron raises a window there only through
    // the window manager), so the ball's window is made again, after the probe.
    selftestHooks.ball!.again();
    await until(() => !!selftestHooks.ball!.win()?.isVisible(), 5000);
    await sleep(1700);
  }
  const ball = selftestHooks.ball!.win()!;
  const clicks = async () => ((await probe.webContents.executeJavaScript("window.clicks.length").catch(() => -1)) as number);
  const where = async () => `probe at ${JSON.stringify(probe.getBounds())}, its clicks ${JSON.stringify(await probe.webContents.executeJavaScript("window.clicks").catch(() => null))}`;
  const presses = () => selftestHooks.ball!.state().presses;
  const corner = { x: b.x + 3, y: b.y + 3 };
  const p0 = presses();
  const r1 = await cue("click", { x: corner.x, y: corner.y, scale });
  await sleep(500);
  const afterCorner = await clicks();
  const p1 = presses();
  const throughAtCorner = selftestHooks.ball!.state().through;
  const r2 = await cue("click", { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2), scale });
  await sleep(500);
  const afterBall = await clicks();
  const p2 = presses();
  const throughAtBall = selftestHooks.ball!.state().through;
  if (r1.skip || r2.skip) console.log("[desktop] skipped the real clicks");
  else {
    say(p1 === p0, "a real click on the ball's transparent corner does not reach the ball", `the ball's presses ${p0} → ${p1}`);
    say(p2 === p1 + 1, "a real click on the ball reaches the ball", `the ball's presses ${p1} → ${p2}; letting clicks through (forwarding) after the corner ${throughAtCorner}, after the ball ${throughAtBall}`);
    say(!ball.isFocused(), "a real click on the ball does not take the keyboard", `ball focused ${ball.isFocused()}`);
    if (wm) {
      say(afterCorner === 1, "the corner's click reaches the window under the ball", `${await where()}`);
      say(afterBall === afterCorner, "the ball's click does not reach the window raised after it (the ball stays above it)", `clicks under the ball ${afterCorner} → ${afterBall}; ball at ${JSON.stringify(ball.getBounds())}`);
    } else console.log(`[desktop] unverified: no window manager here keeps a window above (_NET_WM_STATE_ABOVE), so the ball over another window is not checked (the window at its corner got ${afterCorner} then ${afterBall} clicks)`);
  }
  probe.destroy();
}
