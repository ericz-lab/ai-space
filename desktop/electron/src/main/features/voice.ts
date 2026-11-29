/**
 * Voice in any app (docs/electron-desktop.md#voice), the native clients' system-wide voice input:
 *
 * - **Hold a key, talk, let go** (Preferences › Voice, off by default): the overlay shows what is
 *   heard; the text goes into the field in front (this window's own field, else a paste into the
 *   app in front, else the clipboard).
 * - **Hold a second key** for a spoken note: the words go to an app of the Space
 *   (`POST /api/capture/text|image?to=`), with a screenshot when it takes pictures.
 * - **`ai-space --dictate`** toggles a recording where no key hook can run (Wayland).
 * - **Try it** in Preferences shows what the Space heard, without pasting.
 *
 * The flow is src/main/voice-flow.ts (core's `LiveSession` underneath), the keys
 * src/main/voice-keys.ts, the overlay src/main/voice-overlay.ts, the paste and the screenshot
 * src/main/voice-system.ts; the decisions are src/shared/dictation.ts and hold-key.ts.
 *
 * The developer drive (only with AI_SPACE_DEV_DRIVE=1, in a hidden `--screenshot` run;
 * dev/voice-drive.ts runs it): `--voice-drive=field|note|try|toggle` feeds the key down and up and
 * `--voice-wav=<file>` as the microphone, and prints what would be pasted or sent
 * (`[voice] …`), never pasting (`--voice-hold=<ms>` how long the key is held, `--voice-cookie=
 * <name>=<value>` a cookie put in the Space's session first, `tap` a press too short to count);
 * `--voice-shots=<dir>` saves the overlay in each of its states.
 */
import { app, clipboard } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { voiceCode } from "../../../../linux/src/core/voice.ts";
import { applyVoicePatch, type CaptureTarget, keysClash, type OverlayState, overlayView, type OverlayWords, parseVoiceSettings, pasteKeys, takesShot, targetTitle, textTargets, type VoicePatch, type VoiceSettings } from "../../shared/dictation.ts";
import { HOOK_CODE, holdKeyLabel, holdKeys, type HoldKeyId, toggleAction } from "../../shared/hold-key.ts";
import type { Result } from "../../shared/ipc.ts";
import { wavTo16k } from "../../shared/audio.ts";
import type { Ctx, Feature } from "../ctx.ts";
import { type FlowDeps, type MicEvents, type VoiceKey, VoiceFlow } from "../voice-flow.ts";
import { isWayland, KeyHook, type HookStatus } from "../voice-keys.ts";
import { VoiceOverlay } from "../voice-overlay.ts";
import { sessionCookies } from "../protocol.ts";
import { spaceSocketHeaders, spaceSocketUrl } from "../space-socket.ts";
import { deferredSocket, headerSocket, postForm } from "../voice-space.ts";
import { ask, fakeScreen, openPane, type PermissionKind, type Permissions, permissions, putText, screenShot } from "../voice-system.ts";

/** What Preferences › Voice draws (`features.voice` of the window's state). */
export type VoiceView = {
  settings: VoiceSettings;
  keys: { dictation: { id: HoldKeyId; label: string }[]; notes: { id: HoldKeyId; label: string }[] };
  clash: boolean;
  hook: HookStatus;
  wayland: boolean;
  /** The command to bind under Wayland. */
  dictateCommand: string;
  permissions: Permissions;
  space?: string;
  targets: { state: "idle" | "loading" | "ok" | "failed"; list: { id: string; title: string; image: boolean }[]; error?: string };
  trial: { phase: "idle" | "listening" | "working" | "done"; text?: string; error?: string };
};

declare module "../../shared/ipc.ts" {
  interface Invokes {
    "voice.set": (patch: VoicePatch) => Result<VoiceSettings>;
    /** Opens the system's settings pane for a permission (`open`), or shows the system's prompt (`ask`). */
    "voice.permission": (kind: PermissionKind, action: "open" | "ask") => Result<true>;
    "voice.try": (action: "start" | "stop") => Result<true>;
    "voice.targets": () => Result<true>;
  }
}

const NAME = "voice";
const drive = process.env.AI_SPACE_DEV_DRIVE === "1";
const argValue = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

export const voiceFeature: Feature = {
  name: NAME,
  register(ctx) {
    // A hidden screenshot run can draw another OS's section (`--platform`); it is dry, so nothing native depends on it.
    const platform = (ctx.flags.screenshot && ctx.flags.platform) || ctx.platform;
    const dist = join(app.getAppPath(), "dist");
    const driveFlow = drive ? argValue("voice-drive") : undefined;
    const driveShots = drive ? argValue("voice-shots") : undefined;
    // Every hidden `--screenshot` run is dry too: no native key hook, so a real key press during
    // an automated run can never start the microphone, and nothing is ever pasted.
    const dry = !!driveFlow || !!driveShots || !!ctx.flags.screenshot;
    const out = (line: string) => console.log(`[voice] ${line}`);
    let lastLine = "";

    let settings = parseVoiceSettings(ctx.settings.feature(NAME), platform);
    const hook = new KeyHook(platform, ctx.log, dry);
    const overlay = new VoiceOverlay({ distDir: dist, platform, quiet: !!ctx.flags.screenshot, log: ctx.log });
    let targets: VoiceView["targets"] = { state: "idle", list: [] };
    let trial: VoiceView["trial"] = { phase: "idle" };

    const t = (key: VoiceKey, vars: Record<string, string> = {}) => ctx.i18n.t(key, vars);
    const words = (): OverlayWords => ({
      badgeField: t("voiceBadgeField"),
      badgeFieldDetail: t("voiceBadgeFieldDetail"),
      badgeNote: (a) => t("voiceBadgeNote", { app: a }),
      badgeNoteUnknown: t("voiceBadgeNoteUnknown"),
      badgeTry: t("voiceBadgeTry"),
      badgeTryDetail: t("voiceBadgeTryDetail"),
      shotMark: t("voiceShotMark"),
      speakNow: t("voiceSpeakNow"),
      letGoInsert: t("voiceLetGoInsert"),
      letGoSend: (a) => t("voiceLetGoSend", { app: a }),
      letGoSendUnknown: t("voiceLetGoSendUnknown"),
      tryFooter: t("voiceTryFooter"),
      toggleFooter: t("voiceToggleFooter"),
      transcribing: t("voiceTranscribing"),
      sending: (a) => t("voiceSending", { app: a }),
      sendingUnknown: t("voiceSendingUnknown"),
      kept: (a, label, shot) => (label ? t(shot ? "voiceKeptLabelShot" : "voiceKeptLabel", { app: a, label }) : t(shot ? "voiceKeptShot" : "voiceKept", { app: a })),
    });

    const screenGranted = () => platform !== "darwin" || permissions(platform).screen === "granted";

    // ------------------------------------------------------------ the microphone: the overlay's, or the drive's WAV

    const wavMic = (file: string) => {
      let timer: ReturnType<typeof setInterval> | null = null;
      return {
        start(e: MicEvents) {
          void readFile(file).then(
            (b) => {
              const pcm = wavTo16k(new Uint8Array(b));
              if (!pcm) return e.fail("failed", `${file} is not a 16-bit PCM WAV`);
              e.open();
              let at = 0;
              // 100 ms of audio every 25 ms: four times as fast as spoken, the same frames.
              timer = setInterval(() => {
                if (at >= pcm.length) return;
                e.audio(pcm.subarray(at, at + 3200));
                at += 3200;
              }, 25);
            },
            (err: Error) => e.fail("missing", err.message),
          );
        },
        stop() {
          if (timer) clearInterval(timer);
          timer = null;
        },
      };
    };
    const wav = argValue("voice-wav");
    const mic: FlowDeps["mic"] = dry && wav ? wavMic(wav) : { start: (e) => void overlay.startMic(e), stop: () => overlay.stopMic() };

    // ------------------------------------------------------------ the flow

    const flow = new VoiceFlow({
      now: () => Date.now(),
      after: (ms, fn) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
      say: t,
      lang: () => ctx.i18n.lang(),
      space: () => {
        const sp = ctx.spaces.selected();
        return sp ? { id: sp.conn.id, name: sp.conn.name, status: sp.monitor.status.kind } : undefined;
      },
      getJson: (conn, path) => need(conn).client.get(path),
      postJson: (conn, path, body) => need(conn).client.send("POST", path, body),
      postForm: (conn, path, fields, file) => {
        const sp = need(conn);
        return postForm(sp.fetch, sp.conn.url, path, fields, file);
      },
      openSocket: (conn, path) => {
        const sp = need(conn);
        return deferredSocket(async () => {
          const url = spaceSocketUrl(sp.conn.url, path);
          if (!url) throw new Error(`not a socket of the Space: ${path}`);
          return headerSocket(url, spaceSocketHeaders(sp.conn.url, await sessionCookies(sp, url.replace(/^ws/i, "http")), sp.session.getUserAgent()));
        });
      },
      mic,
      overlay: (s) => {
        const line = s ? `overlay ${s.phase}${s.text ? ` "${s.text}"` : ""}${s.message ? ` "${s.message}"` : ""}${s.shot ? " (screenshot)" : ""}` : "overlay hidden";
        if (dry && line !== lastLine) out(line);
        lastLine = line;
        void overlay.show(s ? overlayView(s, words()) : null);
      },
      deliverField: async (text) => {
        if (dry) {
          out(`would paste into the field in front: ${text}`);
          return "paste";
        }
        return putText({ text, main: ctx.windows.main(), platform, canPost: hook.canPost(), post: () => hook.paste(), log: ctx.log });
      },
      toClipboard: (text) => {
        if (dry) return out(`would leave on the clipboard: ${text}`);
        void clipboard.writeText(text);
      },
      clipboardNote: () => (isWayland() ? t("voiceOnClipboardWayland") : t("voiceOnClipboard", { keys: pasteKeys(platform) })),
      shot: async () => (dry ? fakeScreen() : screenShot(ctx.log)),
      language: () => voiceCode(settings.language, ctx.i18n.lang()),
      chosenTarget: (conn) => settings.notesTargets[conn],
      wantsShot: (dest) => takesShot(dest, settings.screenshot, dry || screenGranted()),
      newId: () => crypto.randomUUID(),
      tried: (r) => {
        trial = "text" in r ? { phase: "done", text: r.text } : { phase: "done", error: r.error };
        publish();
      },
      ...(dry ? { report: (l: string) => out(l) } : {}),
      log: ctx.log,
    });

    function need(conn: string) {
      const sp = ctx.spaces.get(conn);
      if (!sp) throw new Error("the Space is no longer saved");
      return sp;
    }

    // ------------------------------------------------------------ the keys

    const bindKeys = () => {
      const b = [];
      const cap = (k: HoldKeyId) => holdKeyLabel(k, ctx.i18n.lang());
      if (settings.dictation)
        b.push({ id: "dictation", key: settings.dictationKey, start: () => flow.press("field", { keyCap: cap(settings.dictationKey) }), stop: () => flow.release("field"), cancel: () => flow.cancel() });
      if (settings.notes && !keysClash(settings))
        b.push({ id: "notes", key: settings.notesKey, start: () => flow.press("note", { keyCap: cap(settings.notesKey) }), stop: () => flow.release("note"), cancel: () => flow.cancel() });
      const s = hook.set(b);
      publish();
      return s;
    };

    // macOS: a hook made before the Accessibility grant is made again once it arrives (looked at every 3 s while missing).
    let recheck: ReturnType<typeof setInterval> | null = null;
    const watchGrant = () => {
      const waiting = hook.state.state === "unavailable" && hook.state.reason === "permission";
      if (waiting && !recheck)
        recheck = setInterval(() => {
          if (permissions(platform).accessibility === "granted") bindKeys();
          if (!(hook.state.state === "unavailable" && hook.state.reason === "permission")) {
            clearInterval(recheck!);
            recheck = null;
          }
        }, 3000);
    };

    // ------------------------------------------------------------ Preferences › Voice

    const loadTargets = async () => {
      const sp = ctx.spaces.selected();
      if (!sp || !settings.notes) {
        targets = { state: "idle", list: [] };
        return publish();
      }
      targets = { state: "loading", list: targets.list };
      publish();
      try {
        const list: CaptureTarget[] = textTargets(await sp.client.get("/api/capture"));
        targets = { state: "ok", list: list.map((x) => ({ id: x.id, title: targetTitle(x, ctx.i18n.lang()), image: !!x.kinds?.includes("image") })) };
      } catch (e) {
        targets = { state: "failed", list: [], error: (e as Error).message };
      }
      publish();
    };

    function view(): VoiceView {
      const lang = ctx.i18n.lang();
      const label = (k: HoldKeyId) => ({ id: k, label: holdKeyLabel(k, lang) });
      const sp = ctx.spaces.selected();
      return {
        settings,
        keys: { dictation: holdKeys(platform, "dictation").map(label), notes: holdKeys(platform, "notes").map(label) },
        clash: keysClash(settings),
        hook: hook.state,
        wayland: isWayland(),
        dictateCommand: `${process.env.APPIMAGE || process.execPath}${app.isPackaged ? "" : ` ${app.getAppPath()}`} --dictate`,
        permissions: permissions(platform),
        ...(sp ? { space: sp.conn.name } : {}),
        targets,
        trial,
      };
    }
    let lastView = "";
    function publish(): void {
      const v = view();
      const key = JSON.stringify(v);
      if (key === lastView) return;
      lastView = key;
      ctx.state.feature(NAME, v);
    }

    ctx.ipc.handle("voice.set", async (_e, patch) => {
      const next = applyVoicePatch(settings, patch, platform);
      if (!next) return { ok: false, error: "invalid voice settings" };
      const prev = settings;
      settings = next;
      await ctx.settings.setFeature(NAME, next);
      bindKeys();
      watchGrant();
      if (platform === "darwin") {
        // Turning a key on asks for Accessibility once; the screenshot asks for Screen Recording.
        if ((next.dictation && !prev.dictation) || (next.notes && !prev.notes)) if (permissions(platform).accessibility !== "granted") void ask(platform, "accessibility");
        if (next.notes && next.screenshot && (!prev.notes || !prev.screenshot) && permissions(platform).screen === "not-determined") void ask(platform, "screen");
      }
      if (next.notes !== prev.notes) void loadTargets();
      return { ok: true, data: next };
    });
    ctx.ipc.handle("voice.permission", async (_e, kind, action) => {
      if (!["accessibility", "microphone", "screen"].includes(kind)) return { ok: false, error: "unknown permission" };
      if (action === "ask") await ask(platform, kind);
      else if (!openPane(platform, kind)) return { ok: false, error: "no settings pane" };
      publish();
      return { ok: true, data: true };
    });
    ctx.ipc.handle("voice.try", (_e, action) => {
      if (action === "start") {
        if (flow.busy !== "idle") return { ok: false, error: "busy" };
        trial = { phase: "listening" };
        flow.press("try");
      } else if (action === "stop") {
        if (flow.destination === "try") {
          trial = { phase: "working" };
          flow.release("try");
        }
      } else return { ok: false, error: "unknown action" };
      publish();
      return { ok: true, data: true };
    });
    ctx.ipc.handle("voice.targets", async () => {
      await loadTargets();
      return { ok: true, data: true };
    });

    ctx.spaces.onChange(() => publish());
    ctx.settings.onChange(() => publish());
    let lastSpace = ctx.spaces.selected()?.conn.id;
    ctx.connections.onChange(() => publish());
    ctx.spaces.onChange((id) => {
      const sel = ctx.spaces.selected()?.conn.id;
      if (sel !== lastSpace || (id === sel && targets.state === "failed")) {
        lastSpace = sel;
        void loadTargets();
      }
    });
    // Permissions change in System Settings, not here: looked at again while Preferences › Voice is shown.
    const looking = setInterval(() => {
      if (ctx.nav.route().startsWith("/preferences/voice")) publish();
    }, 2000);
    looking.unref?.();
    app.on("will-quit", () => {
      hook.dispose();
      overlay.dispose();
    });

    // ------------------------------------------------------------ `--dictate`

    const toggle = () => {
      const a = toggleAction(flow.busy);
      if (a === "start") flow.press("field", { toggle: true });
      else if (a === "stop") flow.release("field");
      else if (a === "cancel") flow.cancel();
    };
    app.on("second-instance", (_e, argv) => {
      if (argv.includes("--dictate")) toggle();
    });

    if (driveShots) return void startShots(ctx, overlay, driveShots, words, out);
    if (driveFlow) return void startDrive(ctx, hook, flow, settings, driveFlow, out, toggle, (s) => (settings = s));

    bindKeys();
    watchGrant();
    void loadTargets();
    if (process.argv.includes("--dictate")) setTimeout(toggle, 1500);
  },
};

// ---------------------------------------------------------------- the developer drive

async function whenReady(ctx: Ctx, ms = 15_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (ctx.spaces.selected()?.monitor.status.kind === "ready") return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function startDrive(ctx: Ctx, hook: KeyHook, flow: VoiceFlow, s: VoiceSettings, which: string, out: (l: string) => void, toggle: () => void, setSettings: (s: VoiceSettings) => void): Promise<void> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const settings = { ...s, dictation: true, notes: true, notesKey: s.notesKey === s.dictationKey ? holdKeys(ctx.platform, "notes").find((k) => k !== s.dictationKey)! : s.notesKey };
  setSettings(settings);
  const cap = (k: HoldKeyId) => holdKeyLabel(k, ctx.i18n.lang());
  hook.set([
    { id: "dictation", key: settings.dictationKey, start: () => (out("key held: recording"), flow.press("field", { keyCap: cap(settings.dictationKey) })), stop: () => flow.release("field"), cancel: () => flow.cancel() },
    { id: "notes", key: settings.notesKey, start: () => (out("key held: recording a note"), flow.press("note", { keyCap: cap(settings.notesKey) })), stop: () => flow.release("note"), cancel: () => flow.cancel() },
  ]);
  // A signed-in session (the access layer's cookie), as a person who signed in has.
  const cookie = argValue("voice-cookie");
  const sel = ctx.spaces.selected();
  if (cookie && sel) {
    const [name, value] = cookie.split("=");
    await sel.session.cookies.set({ url: sel.conn.url, name: name!, value: value ?? "", httpOnly: true });
    await ctx.spaces.refresh(sel.conn.id);
  }
  if (!(await whenReady(ctx))) {
    out("fail: the Space is not ready");
    return ctx.flags.screenshot ? app.exit(1) : undefined;
  }
  const holdMs = Number(argValue("voice-hold") ?? 2000);
  const key = which === "note" ? settings.notesKey : settings.dictationKey;
  out(`drive ${which}: key ${key}, hold ${holdMs} ms, WAV ${argValue("voice-wav") ?? "(none)"}`);
  if (which === "tap") {
    hook.feed(HOOK_CODE[key], true);
    await sleep(120);
    hook.feed(HOOK_CODE[key], false);
    await sleep(500);
    out(`after a tap: ${flow.busy}`);
  } else if (which === "toggle") {
    toggle();
    await sleep(holdMs);
    toggle();
  } else if (which === "try") {
    flow.press("try");
    await sleep(holdMs);
    flow.release("try");
  } else {
    hook.feed(HOOK_CODE[key], true);
    await sleep(holdMs);
    hook.feed(HOOK_CODE[key], false);
  }
  const end = Date.now() + 20_000;
  while (flow.busy !== "idle" && Date.now() < end) await sleep(100);
  await sleep(300);
  out(`done: ${flow.busy}`);
  if (ctx.flags.screenshot) app.exit(0);
}

async function startShots(ctx: Ctx, overlay: VoiceOverlay, dir: string, words: () => OverlayWords, out: (l: string) => void): Promise<void> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const theme = ctx.flags.theme ?? "light";
  const zh = ctx.i18n.lang() === "zh";
  const levels = Array.from({ length: 36 }, (_, i) => Math.max(0, Math.min(1, 0.35 + 0.3 * Math.sin(i / 2.2) + 0.2 * Math.sin(i * 1.7))));
  const space = "Studio";
  const app2 = zh ? "口谕" : "Orders";
  const said = zh ? "周五订去杭州的高铁，把行程发我" : "Book the train to Hangzhou on Friday and send me the plan";
  const startedAt = Date.now() - 7_000;
  const mac = ctx.platform === "darwin";
  const fieldCap = holdKeyLabel(mac ? "rightCommand" : "rightCtrl", ctx.i18n.lang());
  const noteCap = holdKeyLabel(mac ? "rightOption" : "rightAlt", ctx.i18n.lang());
  const states: [string, OverlayState][] = [
    ["starting", { dest: "field", phase: "starting", space, text: "", levels: [], keyCap: fieldCap }],
    ["listening", { dest: "field", phase: "listening", space, text: said, levels, startedAt, keyCap: fieldCap }],
    ["listening-long", { dest: "field", phase: "listening", space, text: Array(6).fill(said).join(zh ? "，" : ", "), levels, startedAt: Date.now() - 84_000, keyCap: fieldCap }],
    ["transcribing", { dest: "field", phase: "transcribing", space, text: said, levels, startedAt, keyCap: fieldCap }],
    ["note-listening", { dest: "note", phase: "listening", space, app: app2, text: said, levels, startedAt, shot: true, keyCap: noteCap }],
    ["note-sending", { dest: "note", phase: "sending", space, app: app2, text: said, levels, startedAt, shot: true }],
    ["note-kept", { dest: "note", phase: "kept", space, app: app2, text: said, levels: [], label: zh ? "口谕 #12" : "Order #12", shot: true }],
    ["not-configured", { dest: "field", phase: "note", space, text: "", levels: [], message: ctx.i18n.t("voiceNotConfigured", { space }) }],
    ["offline", { dest: "field", phase: "note", space, text: "", levels: [], message: ctx.i18n.t("voiceOffline", { space }) }],
    ["not-heard", { dest: "field", phase: "note", space, text: "", levels: [], message: ctx.i18n.t("voiceNotHeard") }],
    ["clipboard", { dest: "field", phase: "note", space, text: "", levels: [], message: ctx.i18n.t("voiceOnClipboard", { keys: mac ? "⌘V" : "Ctrl+V" }), clipboard: true }],
    ["note-failed", { dest: "note", phase: "note", space, app: app2, text: "", levels: [], message: ctx.i18n.t("voiceSendFailed", { app: app2, reason: "database is locked" }), clipboard: true }],
    ["toggle", { dest: "field", phase: "listening", space, text: said, levels, startedAt, toggle: true }],
  ];
  for (const [name, s] of states) {
    await overlay.show(overlayView(s, words()), true);
    await sleep(700);
    const png = await overlay.capture();
    if (!png) {
      out(`fail: no picture of ${name}`);
      continue;
    }
    const file = join(dir, `overlay-${name}-${theme}${ctx.i18n.lang() === "zh" ? "-zh" : ""}.png`);
    await writeFile(file, png);
    out(`shot ${file}`);
  }
  app.exit(0);
}
