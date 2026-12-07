import { useEffect, useRef, useState } from "react";
import { getJson } from "./api.ts";
import { DesktopPlayer, type PlayerInfo } from "./desktop-player.ts";
import { useLang } from "./i18n.ts";
import { pollWhileVisible } from "./poll.ts";

// Desktop window (a floating panel): another machine's screen, or this one's (docs/desktop.md).
// - One session at a time; picking another machine ends the current one.
// - Opening is the terminal's two requests: POST for a one-time ticket (same-origin, optional
//   passphrase header), then the socket with the ticket. desktop-player.ts decodes and draws, sends
//   input and acknowledges frames, which paces the host.
// - The viewer chooses nothing about the host but video or pictures.

type Machine = { name: string; peer?: string; enabled: boolean; health: "ok" | "down" };
type Status = { enabled: boolean; probing: boolean; modes: string[]; missing: string[]; passphrase: boolean; idleMs: number; viewOnly: boolean; machines: Machine[] };

const baseOf = (m: Machine) => (m.peer ? `/api/peers/${encodeURIComponent(m.peer)}/desktop` : "/api/desktop");
/** A path slower than this in video switches to pictures once (docs/desktop.md#two-modes). */
const SLOW_MS = 150;

export default function Desktop({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useLang();
  const [status, setStatus] = useState<Status | null>(null);
  const [err, setErr] = useState("");
  const [machine, setMachine] = useState("");
  const [pass, setPass] = useState("");
  const [needPass, setNeedPass] = useState<string | null>(null);
  const [info, setInfo] = useState<PlayerInfo | null>(null);
  const [on, setOnState] = useState<Machine | null>(null);
  const onRef = useRef<Machine | null>(null);
  const setOn = (m: Machine | null) => {
    onRef.current = m;
    setOnState(m);
  };
  const [autoNote, setAutoNote] = useState(false);
  const passRef = useRef("");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const player = useRef<DesktopPlayer | null>(null);
  const slow = useRef(0);
  const switched = useRef(false);

  const load = () =>
    getJson<Status>("/api/desktop")
      .then((s) => {
        setStatus(s);
        setErr("");
        setMachine((m) => (m && s.machines.some((x) => x.name === m) ? m : (s.machines.find((x) => x.enabled) ?? s.machines[0])?.name ?? ""));
      })
      .catch((e) => setErr(String((e as Error).message || e)));

  useEffect(() => {
    if (!open) return;
    load();
    return pollWhileVisible(load, 30_000);
  }, [open]);

  // Ends with the window (a host page closed, src/web/host-pages.ts).
  useEffect(() => () => player.current?.close(), []);

  const onInfo = (i: PlayerInfo) => {
    setInfo({ ...i });
    if (i.mode === "video" && onRef.current?.peer && typeof i.delayMs === "number" && !switched.current) {
      slow.current = i.delayMs > SLOW_MS ? slow.current + 1 : 0;
      if (slow.current >= 5 && i.modes.includes("pictures")) {
        switched.current = true;
        setAutoNote(true);
        player.current?.setMode("pictures");
      }
    }
  };

  const stop = () => {
    player.current?.close();
    player.current = null;
    setOn(null);
    setInfo(null);
    load();
  };

  const start = async () => {
    const m = status?.machines.find((x) => x.name === machine);
    if (!m || !canvasRef.current) return;
    if (!m.enabled) {
      setErr(t("desk.disabled", { name: m.name }));
      return;
    }
    player.current?.close();
    slow.current = 0;
    switched.current = false;
    setAutoNote(false);
    setErr("");
    setOn(m);
    setInfo({ state: "connecting", modes: [], input: false });
    const base = baseOf(m);
    try {
      const r = await fetch(`${base}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(passRef.current ? { "x-desktop-passphrase": passRef.current } : {}) },
        body: "{}",
      });
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; ticket?: string; error?: string };
      if (!r.ok || !j.ok || !j.ticket) {
        if (r.status === 401) {
          passRef.current = "";
          setPass("");
          setNeedPass(j.error || "passphrase required");
        }
        throw new Error(j.error || `HTTP ${r.status}`);
      }
      const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${base}/ws?ticket=${encodeURIComponent(j.ticket)}`);
      player.current = new DesktopPlayer(ws, canvasRef.current, onInfo);
      canvasRef.current.focus();
    } catch (e) {
      setInfo({ state: "closed", modes: [], input: false, note: (e as Error).message });
    }
  };

  const fullscreen = async () => {
    const el = wrapRef.current;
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

  const machines = status?.machines ?? [];
  const label = (m: Machine) => (m.peer ? m.name : t("desk.thisMachine", { name: m.name }));
  const live = info && info.state !== "closed";
  const local = machines.find((m) => !m.peer);
  const stats =
    info?.state === "open" && info.mode
      ? [
          info.mode === "video" ? t("desk.video") : t("desk.pictures"),
          on?.peer ? t("desk.pathChannel") : t("desk.pathLocal"),
          info.width ? `${info.width}×${info.height}` : "",
          info.fps !== undefined ? `${info.fps} fps` : "",
          info.kbps !== undefined ? `${info.kbps >= 1000 ? `${(info.kbps / 1000).toFixed(1)} Mbit/s` : `${info.kbps} kbit/s`}` : "",
          typeof info.delayMs === "number" ? t("desk.delay", { ms: info.delayMs }) : "",
          info.input ? "" : t("desk.viewOnly"),
        ]
          .filter(Boolean)
          .join(" · ")
      : "";

  return (
    <div className={`overlay${open ? "" : " off"}`} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="term desk" role="dialog" aria-label={t("desk.title")}>
        <div className="task-head">
          <b>{t("desk.title")}</b>
          <span className="chat-sub">{stats}</span>
          <select className="chat-model" value={machine} onChange={(e) => setMachine(e.target.value)} title={t("desk.machine")} aria-label={t("desk.machine")} disabled={!machines.length}>
            {machines.map((m) => (
              <option key={m.name} value={m.name} disabled={!m.enabled || m.health !== "ok"}>
                {label(m)}
                {!m.enabled ? ` · ${t("desk.off")}` : m.health !== "ok" ? ` · ${t("status.down")}` : ""}
              </option>
            ))}
          </select>
          {live ? (
            <button className="chat-hbtn" title={t("desk.stop")} onClick={stop}>
              ■
            </button>
          ) : (
            <button
              className="chat-hbtn"
              title={t("desk.start")}
              onClick={(e) => {
                e.currentTarget.blur();
                void start();
              }}
              disabled={!machines.some((m) => m.enabled)}
            >
              ▶
            </button>
          )}
          {info?.state === "open" && info.modes.length > 1 && (
            <button className="chat-hbtn" title={info.mode === "video" ? t("desk.toPictures") : t("desk.toVideo")} onClick={() => player.current?.setMode(info.mode === "video" ? "pictures" : "video")}>
              {info.mode === "video" ? "🖼" : "🎞"}
            </button>
          )}
          {info?.state === "open" && info.input && (
            <button className="chat-hbtn" title={t("desk.superKey")} onClick={() => player.current?.combo(["MetaLeft"])}>
              ❖
            </button>
          )}
          <button className="chat-hbtn" title={t("desk.fullscreen")} onClick={() => void fullscreen()} disabled={!live}>
            ⛶
          </button>
          <button className="chat-hbtn" title={t("common.close")} onClick={onClose}>
            ✕
          </button>
        </div>
        {(needPass || (status?.passphrase && !passRef.current && machines.find((m) => m.name === machine && !m.peer))) && (
          <form
            className="term-pass"
            onSubmit={(e) => {
              e.preventDefault();
              passRef.current = pass;
              setNeedPass(null);
              void start();
            }}
          >
            <span className="setnote">{needPass && needPass !== "passphrase required" ? needPass : t("desk.passphraseHint")}</span>
            <div className="term-pass-row">
              <input type="password" autoComplete="off" value={pass} placeholder={t("term.passphrase")} onChange={(e) => setPass(e.target.value)} />
              <button type="submit" className="chat-send" disabled={!pass}>
                {t("term.unlock")}
              </button>
            </div>
          </form>
        )}
        <div className="desk-body" ref={wrapRef}>
          <canvas ref={canvasRef} className={`desk-canvas${info?.state === "open" && info.mode ? "" : " hidden"}`} tabIndex={0} />
          {err && <p className="task-note err">{err}</p>}
          {!err && status === null && <p className="task-note">{t("common.loading")}</p>}
          {!err && status && !info && local && !local.enabled && !machines.some((m) => m.enabled) && (
            <p className="task-note">
              {t("desk.disabled", { name: local.name })}
              {status.missing.length ? ` ${t("desk.missing", { what: status.missing.join("; ") })}` : ""}
            </p>
          )}
          {!err && status && !info && machines.some((m) => m.enabled) && <p className="task-note">{t("desk.empty")}</p>}
          {info?.state === "connecting" && <p className="task-note">{t("desk.connecting")}</p>}
          {info?.state === "open" && !info.mode && <p className="task-note">{t("desk.waiting")}</p>}
          {info?.state === "closed" && <p className="task-note">{info.note ? t("desk.closedWhy", { why: info.note }) : t("desk.closed")}</p>}
          {autoNote && info?.state === "open" && <span className="term-state">{t("desk.autoPictures")}</span>}
        </div>
        <p className="term-note">{t("desk.securityNote")}</p>
      </div>
    </div>
  );
}
