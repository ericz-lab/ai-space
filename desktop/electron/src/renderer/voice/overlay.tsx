/**
 * The voice overlay's page (src/main/voice-overlay.ts): the listening card, in the palette the panel wears
 * (src/renderer/wear.ts) and made as its message box is (src/web/shell/talk.css). It draws what the main process sends, every word
 * already in the client's language (src/shared/dictation.ts `overlayView`), and holds the
 * microphone while a recording runs: 16 kHz through the web panel's own worklet
 * (src/web/voice.ts `captureProcessor`), 100 ms of PCM16 at a time to the main process.
 */
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { microphone } from "../mic.ts";
import { elapsedLabel, METER_BARS, type OverlayView, type ReviewAct, timerWarns } from "../../shared/dictation.ts";
import type { Piece } from "../../../../../src/web/spoken-edits.ts";
import type { FloatLook } from "../../shared/panel-look.ts";
import { wear } from "../wear.ts";
import "../../../../../src/web/styles.css";
import "./overlay.css";

type Msg = FloatLook & { view: OverlayView | null; platform: string; shot?: boolean };
type Api = {
  onView(fn: (m: Msg) => void): void;
  onMic(fn: (cmd: "start" | "stop") => void): void;
  mic(state: { kind: string; detail?: string }): void;
  audio(pcm: ArrayBuffer): void;
  act(act: ReviewAct): void;
};
declare global {
  interface Window {
    voiceOverlay: Api;
  }
}
const api = window.voiceOverlay;

// ---------------------------------------------------------------- the microphone

const mic = microphone(api, true);
api.onMic((cmd) => void (cmd === "start" ? mic.start() : mic.stop()));

// ---------------------------------------------------------------- the card

const Mic = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <rect x="9" y="3" width="6" height="12" rx="3" />
      <path d="M6 11v1a6 6 0 0 0 12 0v-1M12 18v3M9 21h6" />
    </g>
  </svg>
);
const NoteGlyph = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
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
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="currentColor" />
    <path d="M7.4 12.4l3 3 6.2-6.6" fill="none" stroke="var(--solid)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const Warn = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="currentColor" />
    <path d="M12 7v6M12 16.8v.1" stroke="var(--solid)" strokeWidth="2.4" strokeLinecap="round" />
  </svg>
);

function Elapsed({ since, max }: { since: number; max: number | undefined }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return <span className={`vo-time${timerWarns(s, max) ? " warn" : ""}`}>{elapsedLabel(s)}</span>;
}

function Meter({ levels, progress, live }: { levels: number[]; progress: boolean; live: boolean }) {
  if (progress)
    return (
      <div className="vo-meter vo-progress" aria-hidden="true">
        <i />
      </div>
    );
  const kept = levels.length ? levels : Array<number>(METER_BARS).fill(0);
  // The newest in the middle, moving out to both ends: even at the first word it is not a half-empty line.
  const bars = [...kept, ...kept.toReversed()];
  return (
    <div className={`vo-meter${live ? "" : " idle"}`} aria-hidden="true">
      {bars.map((l, i) => (
        <i key={i} style={{ height: `${Math.round(3 + l * 15)}px`, animationDelay: `${(i % 9) * 0.11}s` }} />
      ))}
    </div>
  );
}

const NEW_MS = 40;
/** The words as they come: new ones at the end appear one after another, so that a second's worth does not jump in. */
function Coming({ text, from }: { text: string; from: number }) {
  const fresh = [...text.slice(from)];
  const step = Math.min(NEW_MS, 480 / Math.max(1, fresh.length));
  return (
    <>
      {text.slice(0, from)}
      {fresh.map((c, i) => (
        <span key={`${from}-${i}`} className="vo-new" style={{ animationDelay: `${Math.round(i * step)}ms` }}>
          {c}
        </span>
      ))}
    </>
  );
}

/** Words that take their correction back when pressed. Not a button element: one is a box of its own, and a struck sentence has to run on over lines. */
function Press({ className, undo, children }: { className: string; undo: { label: string; title: string; mark: number } | undefined; children: ReactNode }) {
  if (!undo) return <span className={className}>{children}</span>;
  return (
    <span className={`${className} press`} role="button" title={undo.title} aria-label={undo.label} onClick={() => api.act({ kind: "toggle", mark: undo.mark })}>
      {children}
    </span>
  );
}

/** The words with their corrections, as they are said and afterwards: then struck words are buttons that bring them back. */
function Words({ pieces, review, dim }: { pieces: Piece[]; review?: OverlayView["review"]; dim: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const all = pieces.map((p) => p.text).join("");
  // Only words behind those that stood are new: a correction that moves the rest does not draw it again.
  const was = useRef({ all: "", from: 0 });
  if (was.current.all !== all) was.current = { all, from: all.startsWith(was.current.all) ? was.current.all.length : all.length };
  // Of a long text, what is being said; then the part that was corrected last.
  useLayoutEffect(() => {
    if (!review) box.current?.scrollTo({ top: box.current.scrollHeight });
    else box.current?.querySelector(".vo-struck:last-of-type")?.scrollIntoView({ block: "nearest" });
  }, [all, !review]);
  let at = 0;
  return (
    <div className={`vo-words vo-corrected${dim ? " dim" : ""}`} ref={box}>
      {pieces.map((p, i) => {
        const from = at;
        at += p.text.length;
        const undo = review && p.mark !== undefined ? { label: `${review.undo}: ${p.text.trim() || "↵"}`, title: review.undo, mark: p.mark } : undefined;
        if (p.struck)
          return (
            <Press key={`s${p.mark}`} className="vo-struck" undo={undo}>
              <s>{p.text}</s>
            </Press>
          );
        // Nothing was struck for it: the word put in is what is pressed.
        if (p.added)
          return (
            <Press key={`n${p.mark}`} className="vo-added" undo={undo}>
              <mark>{p.text.trim() ? p.text : "↵"}</mark>
              {!p.text.trim() && p.text}
            </Press>
          );
        if (p.mark !== undefined) return <mark key={`n${p.mark}`}>{p.text}</mark>;
        return <Coming key={`t${i}`} text={p.text} from={Math.min(p.text.length, Math.max(0, was.current.from - from))} />;
      })}
    </div>
  );
}

/** What the person had back, which can be corrected after all. */
function Off({ r }: { r: NonNullable<OverlayView["review"]> }) {
  if (!r.off.length) return null;
  return (
    <div className="vo-off">
      {r.off.map((o) => (
        <button key={o.mark} type="button" className="vo-quiet" title={o.label} aria-label={o.label} onClick={() => api.act({ kind: "toggle", mark: o.mark })}>
          {!o.old ? `+ ${o.now}` : o.now ? `${o.old} → ${o.now}` : <s>{o.old}</s>}
        </button>
      ))}
    </div>
  );
}

function Card({ v }: { v: OverlayView }) {
  const result = v.tone === "warn" || v.tone === "ok";
  const review = v.review;
  const listening = !result && !review && !v.progress && !!v.startedAt;
  const hold = (on: boolean) => review && api.act({ kind: "hold", on });
  return (
    <div className={`vo-card tone-${v.tone}`} role="status" aria-live="polite" onMouseEnter={() => hold(true)} onMouseMove={() => review && !review.held && hold(true)} onMouseLeave={() => hold(false)}>
      <header className="vo-head">
        <span className={`vo-icon${listening ? " live" : ""}`}>{v.tone === "ok" ? <Check /> : v.tone === "warn" ? <Warn /> : v.tone === "note" ? <NoteGlyph /> : <Mic />}</span>
        <b className="vo-badge">{v.badge}</b>
        {v.detail && !result && <span className="vo-detail">{v.detail}</span>}
        {v.mark && (
          <span className="vo-mark">
            <Camera />
            {v.mark}
          </span>
        )}
        <span className="vo-grow" />
        {v.space && <span className="vo-space">{v.space}</span>}
        {v.startedAt !== undefined && <Elapsed since={v.startedAt} max={v.maxSeconds} />}
      </header>
      {review || v.live ? <Words pieces={review?.pieces ?? v.live!} review={review} dim={v.dim} /> : <p className={`vo-words${v.placeholder ? " placeholder" : ""}${v.dim ? " dim" : ""}${result ? " result" : ""}`}>{v.words}</p>}
      {review && <Off r={review} />}
      {!result && (
        <footer className="vo-foot">
          {review ? review.checking && <Meter levels={[]} progress live={false} /> : <Meter levels={v.levels} progress={v.progress} live={listening} />}
          <span className="vo-hint">
            {v.keyCap && <kbd>{v.keyCap}</kbd>}
            {v.footer}
          </span>
          {review && (
            <span className="vo-acts">
              {review.asSaid && (
                <button type="button" className="vo-quiet" onClick={() => api.act({ kind: "asSaid" })}>
                  {review.asSaid}
                </button>
              )}
              <button type="button" className="vo-go" onClick={() => api.act({ kind: "go" })}>
                {/* Fills until the words go by themselves; whole while they wait. */}
                {!review.checking && !review.held && <i key={review.round} style={{ animationDuration: `${review.ms}ms` }} />}
                <span>{review.go}</span>
              </button>
            </span>
          )}
        </footer>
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
    wear(m);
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
