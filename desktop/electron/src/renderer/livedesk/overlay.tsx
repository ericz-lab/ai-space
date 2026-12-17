/**
 * Live Desk's overlay page (src/main/livedesk-overlay.ts): a transparent page over the whole
 * display that draws what the session shows (src/shared/livedesk-view.ts `reduceDesk`), in the web
 * panel's tokens, every word already in the client's language. Nothing here is clicked: the window
 * lets every pointer event through.
 *
 * It also holds the session's audio, both ends in this one page so the browser's echo
 * cancellation hears the speaker:
 * - the microphone: 16 kHz mono through the web panel's own capture worklet (src/web/voice.ts
 *   `captureProcessor`, 100 ms of PCM16 a frame), echo cancellation, noise suppression and auto
 *   gain on, each frame to the main process;
 * - the speaker: the model's PCM16 at `ready.audio.sampleRate` through an AudioWorklet around
 *   `PcmJitter` (src/shared/livedesk-audio.ts), emptied at once by `flush`.
 */
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { captureProcessor } from "../../../../../src/web/voice.ts";
import { speakerProcessor } from "../../shared/livedesk-audio.ts";
import { actionText, animating, captionShown, closedText, confirmShown, type DeskInput, type DeskPush, type DeskView, type DeskWords, emptyDesk, noteShown, noticeShown, reduceDesk } from "../../shared/livedesk-view.ts";
import "../../../../../src/web/styles.css";
import "./overlay.css";

type Api = {
  onPush(fn: (m: DeskPush) => void): void;
  onSpeaker(fn: (pcm: Uint8Array) => void): void;
  onMic(fn: (cmd: "start" | "stop") => void): void;
  mic(state: { kind: string; detail?: string }): void;
  audio(pcm: ArrayBuffer): void;
};
declare global {
  interface Window {
    liveDesk: Api;
  }
}
const api = window.liveDesk;
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

// ---------------------------------------------------------------- the microphone

let rec: { stream: MediaStream; ctx: AudioContext; node: AudioWorkletNode } | null = null;
let wanted = false;

async function startMic(): Promise<void> {
  wanted = true;
  if (rec) return;
  let stream: MediaStream;
  try {
    // All three on: the model's voice plays on this machine, and without echo cancellation it hears itself and stops.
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
  r.node.port.onmessage = null;
  r.stream.getTracks().forEach((t) => t.stop());
  void r.ctx.close().catch(() => {});
}

api.onMic((cmd) => void (cmd === "start" ? startMic() : stopMic()));

// ---------------------------------------------------------------- the speaker

let speaker: { ctx: AudioContext; node: AudioWorkletNode | null; rate: number; waiting: ArrayBuffer[] } | null = null;

function startSpeaker(rate: number): void {
  if (speaker?.rate === rate) return;
  stopSpeaker();
  // A context at the model's own rate: the worklet plays its samples as they are, the system resamples.
  const ctx = new AudioContext({ sampleRate: rate, latencyHint: "interactive" });
  const s: NonNullable<typeof speaker> = { ctx, node: null, rate, waiting: [] };
  speaker = s;
  const url = URL.createObjectURL(new Blob([speakerProcessor()], { type: "text/javascript" }));
  void ctx.audioWorklet
    .addModule(url)
    .then(() => {
      URL.revokeObjectURL(url);
      if (speaker !== s) return;
      const node = new AudioWorkletNode(ctx, "space-speaker", { numberOfInputs: 0, outputChannelCount: [1] });
      node.connect(ctx.destination);
      s.node = node;
      for (const b of s.waiting.splice(0)) node.port.postMessage(b, [b]);
      void ctx.resume().catch(() => {});
    })
    .catch((e: Error) => console.error(`livedesk speaker: ${e.message}`));
}

function stopSpeaker(): void {
  const s = speaker;
  speaker = null;
  if (s) void s.ctx.close().catch(() => {});
}

function flushSpeaker(): void {
  if (!speaker) return;
  speaker.waiting = [];
  speaker.node?.port.postMessage("flush");
}

api.onSpeaker((pcm) => {
  const s = speaker;
  if (!s) return;
  const b = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer;
  if (s.node) s.node.port.postMessage(b, [b]);
  else if (s.waiting.length < 200) s.waiting.push(b);
});

/** A developer screenshot run (dev/livedesk-shots.ts): no sound is made. */
let shotRun = false;

/** What an input does to the audio, beside what it draws. */
function audioOf(m: DeskInput): void {
  if (shotRun) return;
  if (m.type === "ready") startSpeaker(m.audio.sampleRate);
  else if (m.type === "flush" || m.type === "reset" || m.type === "idle") flushSpeaker();
  else if (m.type === "closed") {
    flushSpeaker();
    setTimeout(() => {
      if (!view.ended || view.state !== "ended") return;
      stopSpeaker();
    }, 400);
  }
}

// ---------------------------------------------------------------- the view

let view: DeskView = emptyDesk();

const Cursor = () => (
  <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
    <path d="M4 2.5l15.5 9.2-6.9 1.5 3.9 7.2-2.9 1.5-3.9-7.3L4.9 19z" fill="var(--accent)" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
  </svg>
);

const fill = (template: string, reason: string) => template.replace("{reason}", reason);

function Pill({ v, w, now }: { v: DeskView; w: DeskWords; now: number }) {
  const ended = v.state === "ended";
  const reason = v.ended ? closedText(v.ended.reason, w.reasons) : "";
  const label = ended ? (reason ? fill(w.closedReason, reason) : w.closed) : w.states[v.state];
  // An error of the Server: its code in the client's words, its own message (English) as the detail.
  const check = v.notice?.code === "check";
  // The Operator's progress: its template filled with the Server's words, no detail under it.
  const op = v.notice?.code?.startsWith("operator.") ? w.operator[v.notice.code.slice("operator.".length) as keyof DeskWords["operator"]] : undefined;
  const opLine = op && v.notice ? op.replace("{step}", String(v.notice.step ?? "")).replace("{seconds}", ((v.notice.ms ?? 0) / 1000).toFixed(1)).replace("{text}", v.notice.text) : undefined;
  const said = opLine ?? (check ? w.check : v.notice?.code ? w.errors[v.notice.code as keyof DeskWords["errors"]] : undefined);
  const hint = ended ? "" : v.state === "acting" ? `${w.esc} · ${w.hint}` : w.hint;
  // Ended with no session behind it: a notice alone (the Space is another machine, Live Desk is off there).
  const pill = !ended || !!v.ended;
  return (
    <div className="ld-top">
      {pill && (
        <div className={`ld-pill state-${v.state}`} role="status" aria-live="polite">
          <span className="ld-dot" aria-hidden="true" />
          <b>{label}</b>
          {hint && <small>{hint}</small>}
        </div>
      )}
      {noticeShown(v, now) && v.notice && (
        <div className={`ld-notice tone-${v.notice.tone}`}>
          {said ?? (v.notice.text || v.notice.code)}
          {said && !check && !opLine && v.notice.text && <small>{v.notice.text}</small>}
        </div>
      )}
    </div>
  );
}

function Captions({ v, now }: { v: DeskView; now: number }) {
  const user = captionShown(v.user, now) ? v.user : null;
  const said = captionShown(v.assistant, now) ? v.assistant : null;
  if (!user && !said) return null;
  return (
    <div className="ld-captions">
      {user && <p className={`ld-user${user.final ? " done" : ""}`}>{user.text}</p>}
      {said && <p className={`ld-said${said.final ? " done" : ""}`}>{said.text}</p>}
    </div>
  );
}

function Actions({ v, w }: { v: DeskView; w: DeskWords }) {
  const last = v.actions[v.actions.length - 1];
  const label = last ? actionText(last.label, w.verbs) : "";
  // An element's label goes under its box, where it covers neither the box nor the pointer in it.
  const under = last?.box;
  return (
    <>
      {v.actions.map((a) =>
        a.box ? <div key={`box-${a.id}`} className="ld-box" style={{ left: `${a.box.x * 100}%`, top: `${a.box.y * 100}%`, width: `${a.box.w * 100}%`, height: `${a.box.h * 100}%` }} /> : null,
      )}
      {v.pointer && (
        <div className={`ld-pointer${v.actions.length ? "" : " idle"}${v.pointer.x > 0.8 ? " flip" : ""}`} style={{ left: `${v.pointer.x * 100}%`, top: `${v.pointer.y * 100}%` }}>
          <Cursor />
          {last && !under && <span className="ld-label">{label}</span>}
        </div>
      )}
      {under && (
        <div className="ld-label" style={{ ...(under.x + under.w > 0.8 ? { right: `${(1 - under.x - under.w) * 100}%`, left: "auto" } : { left: `${under.x * 100}%` }), ...(under.y + under.h > 0.92 ? { top: "auto", bottom: `calc(${(1 - under.y) * 100}% + 10px)` } : { top: `calc(${(under.y + under.h) * 100}% + 10px)` }) }}>
          {label}
        </div>
      )}
      {!v.pointer && last && !under && <div className="ld-label ld-label-free">{label}</div>}
      {v.ring && <span key={v.ring.at} className="ld-ring" style={{ left: `${v.ring.x * 100}%`, top: `${v.ring.y * 100}%` }} />}
    </>
  );
}

function Notes({ v, now }: { v: DeskView; now: number }) {
  let corner = 0;
  return (
    <>
      {v.notes.map((n) => {
        const placed = n.x !== undefined && n.y !== undefined;
        const style = placed ? { left: `${n.x! * 100}%`, top: `${n.y! * 100}%` } : { right: "28px", top: `${96 + corner++ * 110}px` };
        const shown = noteShown(n, now, reducedMotion.matches);
        return (
          <div key={n.id} className={`ld-note${placed ? "" : " corner"}`} style={style}>
            {shown}
            {shown.length < n.text.length && <span className="ld-caret" aria-hidden="true" />}
          </div>
        );
      })}
    </>
  );
}

function Confirm({ v, w, now }: { v: DeskView; w: DeskWords; now: number }) {
  if (!confirmShown(v, now) || !v.confirm) return null;
  return (
    <div className="ld-confirm" role="alertdialog" aria-label={v.confirm.question}>
      <p className="ld-question">{v.confirm.question}</p>
      <p className="ld-say">{w.sayYesNo}</p>
      <div className="ld-keys">
        <span className="ld-key yes">
          <kbd>{w.yesKey}</kbd>
          {w.yes}
        </span>
        <span className="ld-key no">
          <kbd>{w.noKey}</kbd>
          {w.no}
        </span>
      </div>
    </div>
  );
}

function Overlay() {
  const [hello, setHello] = useState<Extract<DeskPush, { kind: "hello" }> | null>(null);
  const [, setTick] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    const keepTicking = () => {
      if (timer.current) return;
      timer.current = setInterval(() => {
        setTick((n) => n + 1);
        if (!animating(view, Date.now(), reducedMotion.matches) && timer.current) {
          clearInterval(timer.current);
          timer.current = null;
        }
      }, 50);
    };
    api.onPush((m) => {
      if (m.kind === "hello") {
        const root = document.documentElement;
        root.dataset.theme = m.dark ? "dark" : "light";
        root.style.colorScheme = m.dark ? "dark" : "light";
        root.dataset.platform = m.platform;
        root.toggleAttribute("data-shot", !!m.shot);
        shotRun = !!m.shot;
        setHello(m);
        return;
      }
      view = reduceDesk(view, m.input, Date.now());
      audioOf(m.input);
      setTick((n) => n + 1);
      keepTicking();
    });
  }, []);
  if (!hello) return null;
  const now = Date.now();
  const w = hello.words;
  return (
    <div className="ld-stage">
      <Notes v={view} now={now} />
      <Actions v={view} w={w} />
      <Confirm v={view} w={w} now={now} />
      <Captions v={view} now={now} />
      <Pill v={view} w={w} now={now} />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Overlay />);
