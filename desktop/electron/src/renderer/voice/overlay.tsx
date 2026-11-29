/**
 * The voice overlay's page (src/main/voice-overlay.ts): the listening card the retired native Mac
 * client drew (`DictationOverlay.swift`), in the web panel's tokens and its voice look (the omnibox's
 * microphone, src/web/Omnibox.tsx `.omni-mic`). It draws what the main process sends, every word
 * already in the client's language (src/shared/dictation.ts `overlayView`), and holds the
 * microphone while a recording runs: 16 kHz through the web panel's own worklet
 * (src/web/voice.ts `captureProcessor`), 100 ms of PCM16 at a time to the main process.
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { captureProcessor } from "../../../../../src/web/voice.ts";
import { elapsedLabel, METER_BARS, type OverlayView, timerWarns } from "../../shared/dictation.ts";
import "../../../../../src/web/styles.css";
import "./overlay.css";

type Msg = { view: OverlayView | null; dark: boolean; platform: string; shot?: boolean };
type Api = {
  onView(fn: (m: Msg) => void): void;
  onMic(fn: (cmd: "start" | "stop") => void): void;
  mic(state: { kind: string; detail?: string }): void;
  audio(pcm: ArrayBuffer): void;
};
declare global {
  interface Window {
    voiceOverlay: Api;
  }
}
const api = window.voiceOverlay;

// ---------------------------------------------------------------- the microphone

let rec: { stream: MediaStream; ctx: AudioContext; node: AudioWorkletNode } | null = null;
let wanted = false;

async function startMic(): Promise<void> {
  wanted = true;
  if (rec) return;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    const name = (e as DOMException).name;
    api.mic({ kind: name === "NotAllowedError" || name === "SecurityError" ? "denied" : name === "NotFoundError" || name === "OverconstrainedError" ? "missing" : "failed", detail: (e as Error).message || name });
    return;
  }
  if (!wanted) return stream.getTracks().forEach((t) => t.stop());
  try {
    const ctx = new AudioContext({ sampleRate: 16000 });
    const url = URL.createObjectURL(new Blob([captureProcessor], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const node = new AudioWorkletNode(ctx, "space-voice", { channelCount: 1, channelCountMode: "explicit" });
    node.port.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) api.audio(ev.data);
    };
    ctx.createMediaStreamSource(stream).connect(node);
    rec = { stream, ctx, node };
    if (!wanted) return stopMic();
    api.mic({ kind: "open" });
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    api.mic({ kind: "failed", detail: (e as Error).message });
  }
}

function stopMic(): void {
  wanted = false;
  const r = rec;
  rec = null;
  if (!r) return;
  // The worklet hands over what it holds, then everything is let go.
  r.node.port.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) api.audio(ev.data);
    if (ev.data === "stopped") {
      r.stream.getTracks().forEach((t) => t.stop());
      void r.ctx.close();
    }
  };
  r.node.port.postMessage("stop");
  setTimeout(() => {
    r.stream.getTracks().forEach((t) => t.stop());
    void r.ctx.close().catch(() => {});
  }, 500);
}

api.onMic((cmd) => void (cmd === "start" ? startMic() : stopMic()));

// ---------------------------------------------------------------- the card

const Mic = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <rect x="9" y="3" width="6" height="12" rx="3" />
      <path d="M6 11v1a6 6 0 0 0 12 0v-1M12 18v3M9 21h6" />
    </g>
  </svg>
);
const NoteGlyph = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 4h10l4 4v12H5z" />
      <path d="M15 4v4h4M8.5 12.5h7M8.5 16h5" />
    </g>
  </svg>
);
const Camera = () => (
  <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
      <path d="M4 8h3l1.6-2.4h6.8L17 8h3v11H4z" />
      <circle cx="12" cy="13.2" r="3.4" />
    </g>
  </svg>
);
const Check = () => (
  <svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="currentColor" />
    <path d="M7.4 12.4l3 3 6.2-6.6" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const Warn = () => (
  <svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true">
    <path d="M12 3.2L22 20.5H2z" fill="currentColor" strokeLinejoin="round" />
    <path d="M12 9.6v5M12 17.4v.1" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
  </svg>
);

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return <span className={`vo-time${timerWarns(s) ? " warn" : ""}`}>{elapsedLabel(s)}</span>;
}

function Meter({ levels, progress, live }: { levels: number[]; progress: boolean; live: boolean }) {
  if (progress)
    return (
      <div className="vo-meter vo-progress" aria-hidden="true">
        <i />
      </div>
    );
  const bars = levels.length ? levels : Array<number>(METER_BARS).fill(0);
  return (
    <div className={`vo-meter${live ? "" : " idle"}`} aria-hidden="true">
      {bars.map((l, i) => (
        <i key={i} style={{ height: `${Math.round(8 + l * 40)}px`, animationDelay: `${(i % 9) * 0.11}s` }} />
      ))}
    </div>
  );
}

function Card({ v }: { v: OverlayView }) {
  const result = v.tone === "warn" || v.tone === "ok";
  const listening = !result && !v.progress && !!v.startedAt;
  return (
    <div className={`vo-card tone-${v.tone}`} role="status" aria-live="polite">
      <header className="vo-head">
        <span className="vo-badge">
          {result ? null : v.tone === "note" ? (
            <span className="vo-icon note">
              <NoteGlyph />
            </span>
          ) : (
            <span className={`omni-mic vo-icon${listening ? " recording" : ""}`}>
              <Mic />
            </span>
          )}
          <span className="vo-badge-text">
            <b>{v.badge}</b>
            {v.detail && !result && <small>{v.detail}</small>}
          </span>
        </span>
        {v.mark && (
          <span className="vo-mark">
            <Camera />
            {v.mark}
          </span>
        )}
        <span className="vo-grow" />
        {v.space && <span className="vo-space">{v.space}</span>}
        {v.startedAt !== undefined && <Elapsed since={v.startedAt} />}
      </header>
      {result ? (
        <div className="vo-result">
          <span className="vo-result-glyph">{v.tone === "ok" ? <Check /> : <Warn />}</span>
          <p className="vo-result-text">{v.words}</p>
        </div>
      ) : (
        <>
          <Meter levels={v.levels} progress={v.progress} live={listening} />
          <p className={`vo-words${v.placeholder ? " placeholder" : ""}${v.dim ? " dim" : ""}`}>{v.words}</p>
          <footer className="vo-foot">
            {v.keyCap && <kbd>{v.keyCap}</kbd>}
            <span>{v.footer}</span>
          </footer>
        </>
      )}
    </div>
  );
}

function Overlay() {
  const [m, setM] = useState<Msg | null>(null);
  const [shown, setShown] = useState<OverlayView | null>(null);
  useEffect(() => api.onView(setM), []);
  useEffect(() => {
    if (!m) return;
    const root = document.documentElement;
    root.dataset.theme = m.dark ? "dark" : "light";
    root.style.colorScheme = m.dark ? "dark" : "light";
    root.dataset.platform = m.platform;
    root.toggleAttribute("data-shot", !!m.shot);
    if (m.view) setShown(m.view);
    else {
      const id = setTimeout(() => setShown(null), 180);
      return () => clearTimeout(id);
    }
  }, [m]);
  return <div className={`vo-stage${m?.view ? " in" : ""}`}>{shown && <Card v={shown} />}</div>;
}

createRoot(document.getElementById("root")!).render(<Overlay />);
