import { useEffect, useRef, useState } from "react";
import { getJson, peerApi } from "../api.ts";
import { DesktopPlayer, type PlayerInfo } from "./desktop-player.ts";
import { type DeskStatus, type Machine, type Prefs, type Quality, RECONNECT_DELAYS_MS, type SourceRef, isMacViewer, loadPrefs, machineState, mergeRecent, offersMetaAsCtrl, reconnects, savePrefs, sessionBody, sourceReasonKey } from "./desktop-rules.ts";
import { DesktopHome, DesktopSession, type MachineView, type Overlay } from "./DesktopViews.tsx";
import { useLang } from "../i18n.ts";
import { offlineLast } from "../offline-last.ts";
import { pollWhileVisible } from "../poll.ts";
import { browserStorage } from "../storage.ts";
import { Window } from "../Window.tsx";

// Desktop window (a floating panel): another machine's screen, or this one's (docs/desktop.md#the-viewer).
// - Home: a card per machine (this one first) saying whether it can be used and why not, and the
//   recent sessions of all of them. A peer's own status (`/api/peers/<peer>/desktop`) is read for its
//   system, its lock state and its recent rows; a peer that does not answer just says less.
// - One session at a time. Opening is the terminal's two requests: POST for a one-time ticket
//   (same-origin, optional passphrase header, the chosen quality), then the socket with the ticket.
//   desktop-player.ts decodes and draws, sends input and acknowledges frames, which paces the host.
// - Changing the quality opens a new session and keeps the last picture on screen until the new
//   one draws. Every socket and request carries a generation, so a late answer of an old one is ignored.
// - A session that drops (the host did not end it, the viewer did not leave) is opened again a few
//   times with the last picture kept, inside the host's relock grace (docs/desktop.md#a-locked-screen);
//   Disconnect and the page closing say `bye` so the host locks a screen it unlocked at once.
// - Where the host offers sources (a Mac), the Display menu picks a display or a window; the display
//   is remembered per machine and asked for when a session opens, and a reopened session keeps the source.
// - The drawing lives in DesktopViews.tsx (props only); the rules without the DOM in desktop-rules.ts.

const baseOf = (m: Machine) => peerApi(m.peer, "/desktop");
/** A path slower than this in video switches to pictures once (docs/desktop.md#two-modes). */
const SLOW_MS = 150;
/** After this long connecting, say that someone at the machine may have to allow sharing. */
const SLOW_CONNECT_MS = 3000;
const TOAST_MS = 4000;

export default function Desktop({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useLang();
  const [status, setStatus] = useState<DeskStatus | null>(null);
  const [peers, setPeers] = useState<Record<string, DeskStatus | null>>({});
  const [err, setErr] = useState("");
  const [session, setSession] = useState<string | null>(null);
  const [info, setInfo] = useState<PlayerInfo | null>(null);
  const [picture, setPicture] = useState<{ w: number; h: number } | null>(null);
  const [needPass, setNeedPass] = useState<{ error?: string } | null>(null);
  const [slowConnect, setSlowConnect] = useState(false);
  const [reconnecting, setReconnectingState] = useState(false);
  const reconnectingRef = useRef(false);
  const setReconnecting = (on: boolean) => {
    reconnectingRef.current = on;
    setReconnectingState(on);
  };
  const [toast, setToastState] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [fullscreen, setFullscreen] = useState(false);
  const [, setPrefsTick] = useState(0);
  const passes = useRef(new Map<string, string>());
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cursorRef = useRef<HTMLImageElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const player = useRef<DesktopPlayer | null>(null);
  // A reconnection's old player, still drawing until the new session's ticket is in hand (`connect`'s `keep`).
  const leaving = useRef<DesktopPlayer | null>(null);
  const gen = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const slowTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const slow = useRef(0);
  const switched = useRef(false);
  const unlockedSaid = useRef(false);
  /** The last notice of the host (a switch it made by itself) already shown. */
  const noticeSeen = useRef(0);
  /** What the session showed, kept for a reconnection or a quality change. */
  const lastSource = useRef<SourceRef | undefined>(undefined);
  /** Attempts made to reopen a dropped session, and the next one's timer; null when none is under way. */
  const retry = useRef<{ n: number } | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const setToast = (text: string) => {
    clearTimeout(toastTimer.current);
    setToastState(text);
    toastTimer.current = setTimeout(() => setToastState(null), TOAST_MS);
  };

  const load = () =>
    getJson<DeskStatus>("/api/desktop")
      .then((s) => {
        setStatus(s);
        setErr("");
        // Each usable peer's own status: its system, lock state and recent sessions.
        for (const m of s.machines)
          if (m.peer && m.enabled && m.health === "ok")
            void getJson<DeskStatus>(baseOf(m))
              .then((p) => setPeers((cur) => ({ ...cur, [m.name]: p })))
              .catch(() => setPeers((cur) => ({ ...cur, [m.name]: null })));
      })
      .catch((e) => setErr(String((e as Error).message || e)));

  useEffect(() => {
    if (!open || session) return;
    void load();
    return pollWhileVisible(load, 30_000);
  }, [open, session]);

  // Ends with the window (a host page closed, src/web/host-pages.ts).
  useEffect(
    () => () => {
      gen.current++;
      abort.current?.abort();
      player.current?.close();
      leaving.current?.close();
      clearTimeout(slowTimer.current);
      clearTimeout(toastTimer.current);
      clearTimeout(retryTimer.current);
    },
    [],
  );

  useEffect(() => {
    const on = () => setFullscreen(document.fullscreenElement === rootRef.current && !!rootRef.current);
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);

  const machines = offlineLast(status?.machines ?? [], (m) => m.health === "ok");
  const statusOf = (m: Machine): DeskStatus | undefined => (m.peer ? (peers[m.name] ?? undefined) : (status ?? undefined));
  const views: MachineView[] = machines.map((m) => ({ machine: m, status: statusOf(m), state: machineState(m, statusOf(m)) }));
  const viewOf = (name: string) => views.find((v) => v.machine.name === name);
  const recent = mergeRecent(machines.map((m) => ({ machine: m.name, recent: statusOf(m)?.recent })));
  const prefsOf = (name: string) => loadPrefs(browserStorage() ?? undefined, name);
  const setPrefs = (name: string, p: Prefs) => {
    savePrefs(browserStorage() ?? undefined, name, p);
    setPrefsTick((n) => n + 1);
  };
  const macViewer = isMacViewer(typeof navigator === "undefined" ? undefined : (navigator as Navigator & { userAgentData?: { platform?: string } }));
  const offerMetaFor = (name: string) => offersMetaAsCtrl(macViewer, viewOf(name)?.status?.platform);

  const endPlayer = (o: { keepOld?: boolean } = {}) => {
    gen.current++;
    abort.current?.abort();
    abort.current = null;
    leaving.current?.close();
    leaving.current = null;
    if (o.keepOld) leaving.current = player.current;
    else player.current?.close();
    player.current = null;
    clearTimeout(slowTimer.current);
    clearTimeout(retryTimer.current);
  };
  const dropOld = () => {
    leaving.current?.close();
    leaving.current = null;
  };

  /**
   * The next attempt to reopen a dropped session on `name`, after RECONNECT_DELAYS_MS; past the last one,
   * the closed card with the reason. The picture stays on screen with the "Reconnecting…" badge meanwhile.
   */
  const retryLater = (name: string, i: PlayerInfo, note?: string) => {
    const r = retry.current ?? { n: 0 };
    if (r.n >= RECONNECT_DELAYS_MS.length) {
      retry.current = null;
      setReconnecting(false);
      setInfo({ ...i, state: "closed", note: note || "dropped" });
      return;
    }
    const wait = RECONNECT_DELAYS_MS[r.n]!;
    r.n++;
    retry.current = r;
    setInfo({ ...i, state: "connecting" });
    setReconnecting(true);
    clearTimeout(retryTimer.current);
    const g = gen.current;
    retryTimer.current = setTimeout(() => g === gen.current && void connect(name, { keep: true, retry: true }), wait);
  };

  const onInfoFor = (g: number, m: Machine) => (i: PlayerInfo) => {
    if (g !== gen.current) return;
    // A session that was working (or one being reopened) and closed without the viewer leaving or the host saying why: try again.
    if (i.state === "closed" && !i.left && (i.drawn || retry.current) && reconnects(i.note, i.answered === true)) {
      retryLater(m.name, i, i.note);
      return;
    }
    if (i.drawn) retry.current = null;
    setInfo({ ...i });
    if (i.frameWidth && i.frameHeight) setPicture((p) => (p && p.w === i.frameWidth && p.h === i.frameHeight ? p : { w: i.frameWidth!, h: i.frameHeight! }));
    if (i.drawn && reconnectingRef.current) setReconnecting(false);
    if (i.state !== "connecting") clearTimeout(slowTimer.current);
    if (i.state === "closed") setReconnecting(false);
    if (i.unlocked && !unlockedSaid.current) {
      unlockedSaid.current = true;
      setToast(t("desk.unlocked"));
    }
    if (i.source) lastSource.current = i.source;
    if (i.notice && i.notice.n !== noticeSeen.current) {
      noticeSeen.current = i.notice.n;
      if (i.notice.kind === "mode") setToast(t("desk.tooLargePictures"));
      else {
        const why = sourceReasonKey(i.notice.reason);
        if (why) setToast(t(why.key, why.detail ? { why: why.detail } : undefined));
      }
    }
    if (i.mode === "video" && (m.peer || i.path === "channel") && typeof i.delayMs === "number" && !switched.current) {
      slow.current = i.delayMs > SLOW_MS ? slow.current + 1 : 0;
      if (slow.current >= 5 && i.modes.includes("pictures")) {
        switched.current = true;
        setToast(t("desk.autoPictures"));
        player.current?.setMode("pictures");
      }
    }
  };

  /** Open a session on `name`; `keep` keeps the picture on screen (a reconnection with another quality, or after a drop: `retry`). */
  const connect = async (name: string, opts: { keep?: boolean; quality?: Quality; retry?: boolean } = {}) => {
    const v = viewOf(name);
    if (!v) return;
    if (!opts.retry) retry.current = null;
    // A reconnection asks for the new session before it lets the old one go: the host then never sees
    // "the last session ended" in between, which on a screen it unlocked would lock it and unlock it again.
    endPlayer({ keepOld: opts.keep });
    const g = gen.current;
    setSession(name);
    setNeedPass(null);
    setSlowConnect(false);
    slow.current = 0;
    switched.current = false;
    // A new player counts its notices from one again.
    noticeSeen.current = 0;
    if (!opts.keep) {
      setPicture(null);
      setReconnecting(false);
      unlockedSaid.current = false;
      lastSource.current = undefined;
    } else setReconnecting(true);
    const pass = passes.current.get(name) ?? "";
    if (v.status?.passphrase && !pass) {
      setInfo(null);
      dropOld();
      setReconnecting(false);
      setNeedPass({});
      return;
    }
    if (!opts.keep) setInfo({ state: "connecting", modes: [], input: false });
    slowTimer.current = setTimeout(() => g === gen.current && setSlowConnect(true), SLOW_CONNECT_MS);
    const prefs = prefsOf(name);
    const quality = opts.quality ?? prefs.quality;
    const ctl = new AbortController();
    abort.current = ctl;
    const base = baseOf(v.machine);
    try {
      const r = await fetch(`${base}/sessions`, {
        method: "POST",
        signal: ctl.signal,
        headers: { "content-type": "application/json", ...(pass ? { "x-desktop-passphrase": pass } : {}) },
        body: JSON.stringify(sessionBody(quality, v.status, prefs, opts.keep ? lastSource.current : undefined)),
      });
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; ticket?: string; error?: string };
      if (g !== gen.current) return;
      if (!r.ok || !j.ok || !j.ticket) {
        if (r.status === 401) {
          passes.current.delete(name);
          dropOld();
          clearTimeout(slowTimer.current);
          setInfo(null);
          setReconnecting(false);
          retry.current = null;
          setNeedPass(j.error && j.error !== "passphrase required" ? { error: j.error } : {});
          return;
        }
        throw new Error(j.error || `HTTP ${r.status}`);
      }
      dropOld();
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${base}/ws?ticket=${encodeURIComponent(j.ticket)}`);
      player.current = new DesktopPlayer(ws, canvas, onInfoFor(g, v.machine), { viewOnly: prefs.viewOnly, metaAsCtrl: offerMetaFor(name) && prefs.metaAsCtrl, cursorEl: cursorRef.current });
      canvas.focus({ preventScroll: true });
    } catch (e) {
      if (g !== gen.current || ctl.signal.aborted) return;
      dropOld();
      clearTimeout(slowTimer.current);
      // A reopening that failed on the way (the path is still down) waits and tries again.
      if (opts.retry && retry.current) {
        retryLater(name, { state: "closed", modes: [], input: false }, (e as Error).message);
        return;
      }
      setReconnecting(false);
      setInfo({ state: "closed", modes: [], input: false, note: (e as Error).message });
    }
  };

  const home = () => {
    retry.current = null;
    endPlayer();
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    setSession(null);
    setInfo(null);
    setPicture(null);
    setNeedPass(null);
    setReconnecting(false);
    setToastState(null);
  };

  const fullscreenToggle = async () => {
    const el = rootRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
      return;
    }
    await el.requestFullscreen().catch(() => {});
    // Chromium: in fullscreen, Escape and the browser's shortcuts go to the machine too.
    await (navigator as Navigator & { keyboard?: { lock?: () => Promise<void> } }).keyboard?.lock?.().catch(() => {});
    canvasRef.current?.focus();
  };

  const paste = async () => {
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch {
      setToast(t("desk.pasteRefused"));
      return;
    }
    if (!text) return setToast(t("desk.pasteEmpty"));
    const r = player.current?.typeText(text);
    if (!r?.sent) return;
    setToast(r.cut ? t("desk.pasteCut") : t("desk.pasted", { n: [...text].length }));
    canvasRef.current?.focus();
  };

  const v = session ? viewOf(session) : undefined;
  const prefs = session ? prefsOf(session) : null;
  const overlay: Overlay = needPass
    ? { kind: "pass", ...needPass }
    : info?.state === "closed"
      ? { kind: "closed", ...(info.note ? { reason: info.note } : {}) }
      : !reconnecting && (info?.state === "connecting" || (info?.state === "open" && !info.drawn))
        ? { kind: "connecting", waiting: info.state === "open", slow: slowConnect }
        : null;

  return (
    <Window
      open={open}
      onClose={onClose}
      keepMounted
      size="xl"
      className={`term desk${session ? " in-session" : ""}`}
      title={session ? t("desk.screenOf", { name: session }) : t("desk.title")}
      // In a session the picture owns the window: its own toolbar heads it, keys (Escape too) go to
      // the remote machine, and a stray click beside it does not end the session.
      {...(session ? { head: "none" as const, onEscape: () => true, guard: () => true } : {})}
    >
        {session && v && prefs ? (
          <DesktopSession
            machine={v}
            info={info}
            picture={picture}
            canvasRef={canvasRef}
            cursorRef={cursorRef}
            rootRef={rootRef}
            prefs={prefs}
            onPrefs={(p) => {
              setPrefs(session, p);
              player.current?.setViewOnly(p.viewOnly);
              player.current?.setMetaAsCtrl(offerMetaFor(session) && p.metaAsCtrl);
            }}
            overlay={overlay}
            reconnecting={reconnecting}
            toast={toast}
            fullscreen={fullscreen}
            offerMeta={offerMetaFor(session)}
            onCancel={home}
            onBack={home}
            onDisconnect={home}
            onReconnect={() => void connect(session)}
            onPass={(p) => {
              passes.current.set(session, p);
              void connect(session);
            }}
            onQuality={(q) => {
              setPrefs(session, { ...prefsOf(session), quality: q });
              if (q !== (info?.quality ?? prefs.quality)) void connect(session, { keep: true, quality: q });
            }}
            onMode={(m) => player.current?.setMode(m)}
            onSources={() => player.current?.askSources()}
            onSource={(ref) => {
              player.current?.pickSource(ref);
              // A display is remembered for the next session; a window's id does not outlive the window.
              if (ref.display !== undefined) setPrefs(session, { ...prefsOf(session), display: ref.display });
              canvasRef.current?.focus({ preventScroll: true });
            }}
            onCombo={(codes) => {
              player.current?.combo(codes);
              canvasRef.current?.focus();
            }}
            onPaste={() => void paste()}
            onLock={() => player.current?.lock()}
            onFullscreen={() => void fullscreenToggle()}
          />
        ) : (
          <DesktopHome machines={status ? views : null} error={err || undefined} recent={recent} prefsOf={prefsOf} onPrefs={setPrefs} onConnect={(name) => void connect(name)} onRetry={() => void load()} />
        )}
    </Window>
  );
}
