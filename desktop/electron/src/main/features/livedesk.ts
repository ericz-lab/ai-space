/**
 * Live Desk (docs/electron-desktop.md#live-desk, the design docs/livedesk.md): talk with a realtime
 * model that hears the person, watches this screen, speaks back and acts on the screen, all at once,
 * through this computer's Space (`WS /api/livedesk/live`).
 *
 * - **Started** by the global shortcut (Settings › Live Desk; ⌃⌘J / Ctrl+Alt+J by default), the
 *   tray's Start Live Desk, Settings' button, and `--livedesk` (also handed to the running client
 *   by a second launch: a desktop shortcut bound to it works where apps get no shortcut, Wayland).
 * - **While it runs** the shortcut (and `--livedesk`) interrupts, twice within 1.5 s ends it; the
 *   tray's item ends it at once; Esc interrupts while it acts; a confirm is answered aloud or with
 *   ⌃⌘Y / ⌃⌘N (Ctrl+Shift+Y / N elsewhere). Esc and those keys are global shortcuts only while they
 *   mean something: registered when the state turns `acting` or a confirm shows, released at once
 *   after.
 * - The session is src/main/livedesk.ts, the overlay (microphone and speaker included)
 *   src/main/livedesk-overlay.ts with its page src/renderer/livedesk/; the rules
 *   src/shared/livedesk.ts and livedesk-view.ts.
 *
 * The overlay is left out of screenshots and recordings unless Settings › Live Desk's switch
 * (`recordable`) or `--livedesk-recordable` lets them show it (a demo video); the switch applies at
 * once, to an open overlay too.
 *
 * Every hidden `--screenshot` run registers no shortcut and opens no overlay, except the developer
 * drive's pictures of it (`--livedesk-shots=<dir>`, src/main/drive/livedesk-shots.ts).
 */
import { app, globalShortcut } from "electron";
import { keySession } from "../../shared/key-modes.ts";
import { ownCommand } from "../own-command.ts";
import { join } from "node:path";
import { voiceCode } from "../../core/voice.ts";
import { parseVoiceSettings } from "../../shared/dictation.ts";
import { confirmKeys, LIVEDESK_SHORTCUTS, LIVEDESK_SOCKET, LIVEDESK_STATUS, liveDeskAccelerator, type LiveDeskSettings, liveDeskShortcutText, type LiveDeskState, overlayRecordable, parseLiveDeskSettings } from "../../shared/livedesk.ts";
import type { DeskWords } from "../../shared/livedesk-view.ts";
import { isLocalSpace } from "../../shared/preview.ts";
import type { Feature } from "../ctx.ts";
import { liveDeskShots } from "../drive/livedesk-shots.ts";
import { devDrive } from "../drive/selftest-hooks.ts";
import { LiveDesk, type LiveDeskKey } from "../livedesk.ts";
import { LiveDeskOverlay } from "../livedesk-overlay.ts";
import { withWay } from "../microphone.ts";
import { sessionCookies } from "../protocol.ts";
import { spaceSocketHeaders, spaceSocketUrl } from "../space-socket.ts";
import { deferredSocket, headerSocket } from "../voice-space.ts";

const NAME = "livedesk";

export const liveDeskFeature: Feature = {
  name: NAME,
  register(ctx) {
    const quiet = !!ctx.flags.screenshot;
    const platform = ctx.platform;
    const t = (key: LiveDeskKey, vars: Record<string, string> = {}) => ctx.i18n.t(key, vars);
    const settings = (): LiveDeskSettings => parseLiveDeskSettings(ctx.settings.feature(NAME));
    const keys = confirmKeys(platform);
    // Screen recordings show the overlay: Settings' switch, or `--livedesk-recordable` for this run.
    const forced = !!ctx.flags.liveDeskRecordable;
    const recordable = () => overlayRecordable(settings(), forced);

    let bound: string | null = null;
    let registered = false;
    // The developer drive's pictures of the overlay (dev/livedesk-shots.ts): a hidden run only.
    const shots = quiet && devDrive() ? process.argv.find((a) => a.startsWith("--livedesk-shots="))?.slice(17) : undefined;
    // A picture shows the hint a person sees: the shortcut as if bound (a hidden run binds none).
    const hintKey = () => (registered || shots ? liveDeskShortcutText(settings().shortcut, platform) : "");
    const words = (): DeskWords => ({
      states: {
        connecting: t("liveDeskConnecting"),
        listening: t("liveDeskListening"),
        thinking: t("liveDeskThinking"),
        speaking: t("liveDeskSpeaking"),
        acting: t("liveDeskActing"),
        paused: t("liveDeskPaused"),
        ended: t("liveDeskEnded"),
      },
      hint: hintKey() ? t("liveDeskHint", { key: hintKey() }) : t("liveDeskHintNoKey"),
      esc: t("liveDeskEscHint"),
      sayYesNo: t("liveDeskSayYesNo"),
      yes: t("liveDeskYes"),
      no: t("liveDeskNo"),
      yesKey: keys.yesText,
      noKey: keys.noText,
      closed: t("liveDeskClosed"),
      closedReason: t("liveDeskClosedReason", { reason: "{reason}" }),
      verbs: {
        click: t("liveDeskDoClick"),
        "double-click": t("liveDeskDoDoubleClick"),
        "right-click": t("liveDeskDoRightClick"),
        move: t("liveDeskDoMove"),
        drag: t("liveDeskDoDrag"),
        "scroll down": t("liveDeskDoScrollDown"),
        "scroll up": t("liveDeskDoScrollUp"),
        scroll: t("liveDeskDoScroll"),
        type: t("liveDeskDoType"),
        "type one": t("liveDeskDoTypeOne"),
        key: t("liveDeskDoKey"),
        wait: t("liveDeskDoWait"),
        press: t("liveDeskDoPress"),
        focus: t("liveDeskDoFocus"),
        setValue: t("liveDeskDoSetValue"),
        showMenu: t("liveDeskDoShowMenu"),
        increment: t("liveDeskDoIncrement"),
        decrement: t("liveDeskDoDecrement"),
        scrollTo: t("liveDeskDoScrollTo"),
        select: t("liveDeskDoSelect"),
        confirm: t("liveDeskDoConfirm"),
        raise: t("liveDeskDoRaise"),
        open: t("liveDeskDoOpen"),
        show_desktop: t("liveDeskDoShowDesktop"),
        activate: t("liveDeskDoActivate"),
        hide: t("liveDeskDoHide"),
        unhide: t("liveDeskDoUnhide"),
        minimize: t("liveDeskDoMinimize"),
        unminimize: t("liveDeskDoUnminimize"),
        fullscreen: t("liveDeskDoFullscreen"),
        exit_fullscreen: t("liveDeskDoExitFullscreen"),
        place: t("liveDeskDoPlace"),
        close_window: t("liveDeskDoCloseWindow"),
        quit: t("liveDeskDoQuit"),
      },
      check: t("liveDeskCheck"),
      operator: {
        started: t("liveDeskOperatorStarted"),
        step: t("liveDeskOperatorStep"),
        done: t("liveDeskOperatorDone"),
        failed: t("liveDeskOperatorFailed"),
        needs_person: t("liveDeskOperatorNeedsPerson"),
        stopped: t("liveDeskOperatorStopped"),
        front: t("liveDeskOperatorFront"),
      },
      reasons: { stop: "", "client left": "", closed: "", idle: t("liveDeskReasonIdle"), max: t("liveDeskReasonMax"), "screen locked": t("liveDeskReasonLocked"), "server stopping": t("liveDeskReasonStopping") },
      errors: {
        unavailable: t("liveDeskErrorUnavailable"),
        busy: t("liveDeskErrorBusy"),
        no_model: t("liveDeskErrorNoModel"),
        no_host: t("liveDeskErrorNoHost"),
        local_only: t("liveDeskErrorLocalOnly"),
        invalid_request: t("liveDeskErrorInvalid"),
      },
    });
    const overlay = new LiveDeskOverlay({ distDir: join(app.getAppPath(), "dist"), platform, quiet, log: ctx.log, words, recordable });

    /** A global shortcut held only for a while (Esc while acting, the confirm keys while asked). */
    const hold = (accelerator: string, on: boolean, fn: () => void) => {
      if (quiet) return;
      if (!on) return globalShortcut.unregister(accelerator);
      try {
        if (!globalShortcut.register(accelerator, fn)) ctx.log(`livedesk: ${accelerator} is held by another app`);
      } catch (e) {
        ctx.log(`livedesk: ${accelerator}: ${(e as Error).message}`);
      }
    };

    const desk = new LiveDesk({
      now: () => Date.now(),
      after: (ms, fn) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
      say: t,
      space: () => {
        const sp = ctx.spaces.selected();
        return sp ? { id: sp.conn.id, name: sp.conn.name, status: sp.monitor.status.kind, local: isLocalSpace(sp.conn.url) } : undefined;
      },
      status: (conn) => need(conn).client.get(LIVEDESK_STATUS),
      openSocket: (conn) => {
        const sp = need(conn);
        return deferredSocket(async () => {
          const url = spaceSocketUrl(sp.conn.url, LIVEDESK_SOCKET);
          if (!url) throw new Error("not a socket of the Space");
          return headerSocket(url, spaceSocketHeaders(sp.conn.url, await sessionCookies(sp, url.replace(/^ws/i, "http")), sp.session.getUserAgent()));
        });
      },
      // The spoken language: voice input's (Settings › Voice language), which follows the client's.
      language: () => voiceCode(parseVoiceSettings(ctx.settings.feature("voice"), platform).language, ctx.i18n.lang()),
      overlay: {
        open: () => void (quiet ? undefined : overlay.open()),
        push: (i) => void (quiet ? undefined : overlay.push(i)),
        speaker: (pcm) => overlay.speaker(pcm),
        place: (s, d) => overlay.place(s, d),
        hide: (ms) => overlay.hide(ms),
      },
      mic: { start: (e) => void overlay.startMic(withWay(ctx, e)), stop: () => overlay.stopMic() },
      keys: {
        esc: (on) => hold("Escape", on, () => desk.escape()),
        confirm: (on) => {
          hold(keys.yes, on, () => desk.answer(true));
          hold(keys.no, on, () => desk.answer(false));
        },
      },
      changed: () => publish(),
      log: ctx.log,
    });

    ctx.busy.add(() => desk.running);

    function need(conn: string) {
      const sp = ctx.spaces.get(conn);
      if (!sp) throw new Error("the Space is no longer saved");
      return sp;
    }

    function publish(): void {
      const { shortcut } = settings();
      const accelerator = liveDeskAccelerator(shortcut, platform);
      const state: LiveDeskState = { shortcut, accelerator, registered, taken: !!accelerator && !registered && !quiet, wayland: keySession(platform, process.env) === "wayland", command: ownCommand(), running: desk.running, recordable: recordable(), recordableForced: forced };
      ctx.state.feature(NAME, state);
    }

    /** The global shortcut, registered again; whether another app holds it goes to Settings. */
    const bindShortcut = () => {
      if (bound) globalShortcut.unregister(bound);
      bound = null;
      registered = false;
      const accelerator = liveDeskAccelerator(settings().shortcut, platform);
      if (accelerator && !quiet) {
        try {
          registered = globalShortcut.register(accelerator, () => desk.press());
        } catch (e) {
          ctx.log(`livedesk: shortcut: ${(e as Error).message}`);
        }
        if (registered) {
          bound = accelerator;
          ctx.log(`livedesk: shortcut ${accelerator} registered`);
        } else ctx.log(`livedesk: ${accelerator} is held by another app`);
      }
      publish();
    };

    ctx.commands.register("liveDesk.toggle", () => desk.toggle());
    ctx.commands.register("liveDesk.press", () => desk.press());
    ctx.ipc.handle("liveDesk.setShortcut", async (_e, id) => {
      if (!(LIVEDESK_SHORTCUTS as readonly string[]).includes(id as string)) return { ok: false, error: "no such shortcut" };
      await ctx.settings.setFeature(NAME, { ...settings(), shortcut: id });
      bindShortcut();
      return { ok: true, data: true };
    });
    ctx.ipc.handle("liveDesk.setRecordable", async (_e, on) => {
      if (typeof on !== "boolean") return { ok: false, error: "not a switch" };
      await ctx.settings.setFeature(NAME, { ...settings(), recordable: on });
      overlay.recordableChanged();
      ctx.log(`livedesk: overlay ${recordable() ? "shown in" : "left out of"} screen recordings`);
      publish();
      return { ok: true, data: true };
    });
    ctx.ipc.handle("liveDesk.toggle", () => desk.toggle());

    // `--livedesk` from a second launch: the same as the shortcut (a desktop's own shortcut bound to it interrupts and ends too).
    app.on("second-instance", (_e, argv) => {
      if (argv.includes("--livedesk")) desk.press();
    });
    app.on("will-quit", () => {
      desk.stop();
      if (bound) globalShortcut.unregister(bound);
      overlay.dispose();
    });

    bindShortcut();
    if (shots) void liveDeskShots({ overlay, dir: shots, say: t, zh: ctx.i18n.lang() === "zh", theme: ctx.flags.theme ?? "light", out: (l) => console.log(`[livedesk] ${l}`) });
    if (ctx.flags.liveDesk && !quiet) setTimeout(() => desk.press(), 1500);
  },
};
