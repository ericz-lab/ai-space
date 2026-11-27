/**
 * The capsule's page (capsule-listening.html of the design, `.as-capsule`): the one place to speak
 * or type a thing. The main process sends what to show (shared/capsule.ts) and owns the Space; this
 * page draws it, runs the microphone while listening (AudioWorklet → 16 kHz PCM16 frames of 100 ms,
 * shared/audio.ts, sent over the bridge) and sends back what the person did.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Framer, floatToPcm16, levelOf, pcm16Bytes, Resampler } from "../shared/audio.ts";
import type { CapsuleView } from "../shared/capsule.ts";
import { type Key, t as translate } from "../shared/i18n.ts";
import type { CapsuleBridge, MicDevice } from "../shared/ipc.ts";

declare global {
  interface Window {
    capsule: CapsuleBridge;
  }
}
const bridge = () => window.capsule;

type Lang = "zh" | "en";
const BARS = [0.55, 0.8, 1, 0.7, 0.9, 0.6, 0.45];

/** The microphone, from getUserMedia to frames on the bridge. */
class Mic {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;
  private framer = new Framer();
  private stopped = false;

  constructor(
    private readonly onLevel: (v: number) => void,
    private readonly onError: (kind: "denied" | "missing") => void,
  ) {}

  async start(deviceId: string): Promise<void> {
    const constraints = (id: string): MediaStreamConstraints => ({
      audio: { ...(id ? { deviceId: { exact: id } } : {}), channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    try {
      this.stream = await navigator.mediaDevices.getUserMedia(constraints(deviceId)).catch((e: DOMException) => {
        // The chosen microphone is gone: the system's default instead.
        if (deviceId && (e.name === "OverconstrainedError" || e.name === "NotFoundError")) return navigator.mediaDevices.getUserMedia(constraints(""));
        throw e;
      });
    } catch (e) {
      const name = (e as DOMException).name;
      this.onError(name === "NotAllowedError" || name === "SecurityError" ? "denied" : "missing");
      return;
    }
    if (this.stopped) return this.release();
    const ctx = new AudioContext();
    this.ctx = ctx;
    await ctx.audioWorklet.addModule("capsule-worklet.js");
    if (this.stopped) return this.release();
    const resampler = new Resampler(ctx.sampleRate);
    const node = new AudioWorkletNode(ctx, "capsule-capture", { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1 });
    this.node = node;
    node.port.onmessage = (ev: MessageEvent<Float32Array>) => {
      if (this.stopped) return;
      const chunk = ev.data;
      this.onLevel(levelOf(chunk));
      for (const f of this.framer.push(pcm16Bytes(floatToPcm16(resampler.push(chunk))))) bridge().frame(f);
    };
    ctx.createMediaStreamSource(this.stream!).connect(node);
  }

  /** Stop: what is left of the last frame goes out first. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    const rest = this.framer.flush();
    if (rest) bridge().frame(rest);
    this.release();
  }

  private release(): void {
    this.node?.port.close();
    this.node?.disconnect();
    this.stream?.getTracks().forEach((tr) => tr.stop());
    void this.ctx?.close().catch(() => {});
    this.node = null;
    this.stream = null;
    this.ctx = null;
  }
}

function Keycap({ children }: { children: string }) {
  return <span className="as-keycap as-keycap--sm">{children}</span>;
}

/** The level bars: the real input level while the microphone is on, the design's resting motion otherwise. */
function Wave({ level, live }: { level: number; live: boolean }) {
  return (
    <span className={`as-wave${live ? " as-wave--level" : ""}`} aria-hidden="true">
      {BARS.map((k, i) => (
        <i key={i} style={live ? { transform: `scaleY(${Math.max(0.18, Math.min(1, 0.18 + level * k * 1.1)).toFixed(3)})` } : undefined} />
      ))}
    </span>
  );
}

/** Words that keep their newest end in view: the start is cut with an ellipsis when they do not fit. */
function Words({ text, tentative, placeholder }: { text: string; tentative: string; placeholder: string }) {
  const outer = useRef<HTMLSpanElement>(null);
  const inner = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    if (outer.current && inner.current) setCut(inner.current.scrollWidth > outer.current.clientWidth + 1);
  }, [text, tentative]);
  const empty = !text && !tentative;
  return (
    <span className={`as-capsule__text as-capsule__words${cut ? " as-capsule__words--cut" : ""}`} ref={outer}>
      <span ref={inner} className="as-capsule__words-run">
        {empty ? (
          <span className="as-capsule__text--tentative">{placeholder}</span>
        ) : (
          <>
            {text}
            {tentative && <span className="as-capsule__text--tentative">{tentative}</span>}
          </>
        )}
      </span>
    </span>
  );
}

function Capsule() {
  const [view, setView] = useState<CapsuleView | null>(null);
  const [level, setLevel] = useState(0);
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState(false);
  const mic = useRef<Mic | null>(null);
  const micSession = useRef(-1);
  const box = useRef<HTMLElement | null>(null);
  const setBox = useCallback((el: HTMLElement | null) => {
    box.current = el;
  }, []);
  const input = useRef<HTMLInputElement>(null);
  const lastLevelSent = useRef(0);
  const lang: Lang = view?.lang ?? (navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en");
  const t = (key: Key, vars?: Record<string, string | number>) => translate(lang, key, vars);

  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => (document.documentElement.dataset.theme = mq.matches ? "dark" : "light");
    apply();
    mq.addEventListener("change", apply);
    const off = bridge().onView((v) => setView(v));
    const offDevices = bridge().onListDevices(async (id) => {
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        const list: MicDevice[] = all.filter((d) => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications").map((d) => ({ deviceId: d.deviceId, label: d.label }));
        bridge().devices(id, list);
      } catch {
        bridge().devices(id, null);
      }
    });
    bridge().ready();
    return () => {
      mq.removeEventListener("change", apply);
      off();
      offDevices();
    };
  }, []);

  // The microphone runs exactly while the capsule listens (and the audio is not coming from elsewhere).
  useEffect(() => {
    if (!view) return;
    const listening = view.phase === "listening" && !view.micOff;
    if (listening && micSession.current !== view.session) {
      mic.current?.stop();
      micSession.current = view.session;
      setLevel(0);
      const m = new Mic(
        (v) => {
          setLevel((prev) => (v > prev ? v : prev * 0.85 + v * 0.15));
          const now = performance.now();
          if (view.trying && now - lastLevelSent.current > 100) {
            lastLevelSent.current = now;
            bridge().level(v);
          }
        },
        (kind) => bridge().micError(kind),
      );
      mic.current = m;
      void m.start(view.microphone ?? "");
    } else if (!listening && mic.current) {
      mic.current.stop();
      mic.current = null;
    }
  }, [view?.phase, view?.session, view?.micOff]);

  // The box takes the words it opens with; the review its heard words.
  useEffect(() => {
    if (!view) return;
    if (view.phase === "typing" || view.phase === "review" || view.phase === "error") {
      setDraft(view.text);
      setCopied(false);
      requestAnimationFrame(() => input.current?.focus());
    }
  }, [view?.phase, view?.session, view?.error]);

  // The window fits the capsule.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => bridge().size(el.offsetWidth, el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [view?.phase]);

  useEffect(() => {
    if (view && view.phase !== "hidden") requestAnimationFrame(() => requestAnimationFrame(() => bridge().rendered()));
  }, [view]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        bridge().cancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!view || view.phase === "hidden") return null;

  const send = () => {
    if (draft.trim()) bridge().submit(draft);
  };

  if (view.phase === "listening") {
    const placeholder = view.loading ? t("capsule.loading") : view.followUp ? t("capsule.followUp", { title: view.followUp }) : view.trying ? t("capsule.trying") : t("capsule.listening");
    return (
      <div className="as-capsule-stage">
        <div className="as-capsule" ref={setBox}>
          <Wave level={level} live={!view.micOff} />
          <Words text={view.text} tentative={view.tentative} placeholder={placeholder} />
          <span className="as-capsule__divider" />
          <span className="as-capsule__hint">
            {view.pressMode === "hold" ? t("capsule.hint.hold") : t("capsule.hint.toggle")}
            <Keycap>Esc</Keycap>
            {t("capsule.hint.cancel")}
          </span>
        </div>
      </div>
    );
  }

  if (view.phase === "typing" || view.phase === "review") {
    const placeholder = view.followUp ? t("capsule.followUp", { title: view.followUp }) : view.typingReason && view.typingReason !== "tap" && view.typingReason !== "asked" ? t(`capsule.typing.${view.typingReason}` as Key) : t("capsule.typing");
    return (
      <div className="as-capsule-stage">
        <form
          className={`as-capsule as-capsule--input${view.phase === "review" ? " as-capsule--review" : ""}`}
          ref={setBox}
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <input ref={input} className="as-capsule__input" value={draft} placeholder={placeholder} maxLength={20_000} spellCheck={false} onChange={(e) => setDraft(e.target.value)} aria-label={placeholder} />
          <span className="as-capsule__divider" />
          {view.phase === "review" ? (
            <span className="as-capsule__actions">
              <button type="button" className="as-btn as-btn--quiet" onClick={() => bridge().cancel()}>
                {t("action.cancel")}
              </button>
              <button type="submit" className="as-btn" disabled={!draft.trim()}>
                {t("action.confirm")}
              </button>
            </span>
          ) : (
            <span className="as-capsule__hint">
              {t("capsule.hint.typing")}
              <Keycap>Esc</Keycap>
              {t("capsule.hint.cancel")}
            </span>
          )}
        </form>
      </div>
    );
  }

  if (view.phase === "sending") {
    return (
      <div className="as-capsule-stage">
        <div className="as-capsule" ref={setBox}>
          <span className="as-leafmark as-leafmark--live as-leafmark--pulse" aria-hidden="true" />
          <Words text={view.text} tentative="" placeholder={t("capsule.sending")} />
          <span className="as-capsule__divider" />
          <span className="as-capsule__step">{t("capsule.sending")}</span>
        </div>
      </div>
    );
  }

  // error
  const err = view.error ?? "send-failed";
  const keepsWords = !!view.text;
  const canRetry = keepsWords && (err === "send-failed" || err === "offline");
  const message = `${t(`capsule.error.${err}` as Key)}${err === "send-failed" && view.detail ? `：${view.detail}` : ""}`;
  return (
    <div className="as-capsule-stage">
      <form
        className="as-capsule as-capsule--input as-capsule--error"
        ref={setBox}
        onSubmit={(e) => {
          e.preventDefault();
          if (canRetry) send();
        }}
      >
        <span className="as-leafmark as-leafmark--danger" aria-hidden="true" />
        <span className="as-capsule__status as-capsule__status--warning">{lang === "en" ? message.replace("：", ": ") : message}</span>
        {keepsWords && (
          <>
            <span className="as-capsule__divider" />
            <input ref={input} className="as-capsule__input as-capsule__input--kept" value={draft} spellCheck={false} onChange={(e) => setDraft(e.target.value)} aria-label={message} />
          </>
        )}
        <span className="as-capsule__actions">
          {keepsWords && (
            <button
              type="button"
              className="as-btn as-btn--quiet"
              onClick={() => {
                bridge().copy(draft);
                setCopied(true);
              }}
            >
              {copied ? t("capsule.copied") : t("capsule.copy")}
            </button>
          )}
          {(err === "speech-failed" || err === "not-heard") && (
            <button type="button" className="as-btn as-btn--quiet" onClick={() => bridge().typing()}>
              {t("capsule.type")}
            </button>
          )}
          {canRetry && (
            <button type="submit" className="as-btn" disabled={!draft.trim()}>
              {t("action.retry")}
            </button>
          )}
          <button type="button" className="as-btn as-btn--text as-capsule__close" onClick={() => bridge().cancel()} aria-label={t("capsule.close")} title={t("capsule.close")}>
            <svg viewBox="0 0 10 10" aria-hidden="true">
              <path d="M.5.5l9 9M9.5.5l-9 9" stroke="currentColor" strokeWidth="1.2" />
            </svg>
          </button>
        </span>
      </form>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Capsule />);
