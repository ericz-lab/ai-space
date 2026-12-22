import { useEffect, useRef, useState } from "react";
import { getJson, sendJson } from "../../api.ts";
import { Glyph } from "../../Glyph.tsx";
import type { PanelProps } from "../DevelopPanels.tsx";
import { type Key, useLang, withLang } from "../../i18n.ts";
import { withAccent } from "../../theme.ts";
import { IconButton } from "../../Window.tsx";
import { PICK_MAX, PREVIEW_TAG, PREVIEW_VERSION, type ParentType } from "../../../space/develop/preview-protocol.ts";
import { type AddressReason, addressWarning, checkAddress, fromFrame, pickLabel } from "../../../space/develop/preview-rules.ts";
import type { PreviewView, ProbeResult } from "../../../space/develop/preview.ts";
import NativePreview from "./NativePreview.tsx";
import { addPick, setPicks, usePicks } from "./picks.ts";
import { inDesktop, nativePreview } from "./preview-native.ts";
import { stored } from "../../storage.ts";

/**
 * The Develop page's Preview tab (docs/develop.md#preview): a page in a frame, with an address
 * field, back and forward, reload, open in a new tab and a size switch (phone 375, tablet 768, full).
 * It shows what this browser can load: the app the session's directory is the source of (its own
 * address, offered first) or any http(s) address typed, kept per session. Before loading, the Server
 * looks at the page's headers from this machine; a page that refuses to be framed gets a notice
 * instead of a blank box. A page that runs the Space's `/_space/feedback.js` answers the tab's
 * token-checked messages, and then Pick hands an element of it to the composer.
 *
 * Inside the desktop client the page is drawn by a view of the client's instead (NativePreview.tsx,
 * docs/electron-desktop.md#the-develop-preview); a browser, or a client without it, gets the frame.
 */

type Size = "phone" | "tablet" | "full";
const SIZES: { id: Size; width: number | null; label: Key }[] = [
  { id: "phone", width: 375, label: "develop.preview.phone" },
  { id: "tablet", width: 768, label: "develop.preview.tablet" },
  { id: "full", width: null, label: "develop.preview.full" },
];
const SIZE_KEY = "space.develop.previewSize";
/** Hellos to a page that just loaded: its script may run a little after the load event. */
const HELLO_AT_MS = [0, 600, 1800, 4000];
/** No load event by then: say the page may not be coming. */
const SLOW_MS = 10_000;
/** A token is good for two hours on the Server; asked again well before. */
const TOKEN_EVERY_MS = 60 * 60_000;

const REASON_KEY: Record<AddressReason, Key> = {
  empty: "develop.preview.err.empty",
  invalid: "develop.preview.err.invalid",
  scheme: "develop.preview.err.scheme",
  credentials: "develop.preview.err.credentials",
  "too-long": "develop.preview.err.invalid",
  "space-port": "develop.preview.err.spacePort",
  panel: "develop.preview.err.panel",
};

const at = (id: number) => `/api/develop/sessions/${id}/preview`;

function storedSize(): Size {
  const s = stored.get(SIZE_KEY);
  return s === "phone" || s === "tablet" || s === "full" ? s : "full";
}

export default function PreviewPanel(props: PanelProps) {
  // In the desktop client: its own view of the page, once it says it has one.
  const [native, setNative] = useState<boolean | null>(() => (inDesktop() ? null : false));
  useEffect(() => {
    if (native === null) void nativePreview().then(setNative);
  }, []);
  if (native === null) return <div className="dp-preview" />;
  return native ? <NativePreview {...props} /> : <FramedPreview {...props} />;
}

function FramedPreview({ session }: PanelProps) {
  const { t, lang } = useLang();
  const [info, setInfo] = useState<PreviewView | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [draft, setDraft] = useState("");
  const [err, setErr] = useState("");
  // What the frame was told to load, and the stamp that reloads it.
  const [src, setSrc] = useState<string | null>(null);
  const [stamp, setStamp] = useState(0);
  const [trail, setTrail] = useState<{ list: string[]; at: number }>({ list: [], at: -1 });
  const [size, setSize] = useState<Size>(storedSize);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  // The frame waits for the Server's look at the headers, so a refusing page does not flash the browser's error first.
  const [probing, setProbing] = useState(false);
  const probes = useRef(0);
  const [anyway, setAnyway] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [slow, setSlow] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [coop, setCoop] = useState(false);
  const [picking, setPicking] = useState(false);
  const [why, setWhy] = useState(false);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const frame = useRef<HTMLIFrameElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const picks = usePicks(session.id);
  const panelOrigin = typeof location === "undefined" ? "" : location.origin;

  // The address kept for the session, else the app's own; the Space's ports to refuse.
  useEffect(() => {
    let gone = false;
    setInfo(null);
    getJson<PreviewView>(at(session.id)).then(
      (v) => {
        if (gone) return;
        setInfo(v);
        const first = v.address ?? (v.app ? withAccent(withLang(v.app.url, lang), "") : null);
        if (first) go(first, { view: v, save: false });
      },
      (e: Error) => !gone && setLoadErr(e.message),
    );
    return () => {
      gone = true;
    };
  }, [session.id]);

  // The frame's token, bound to this page's origin by the Server.
  useEffect(() => {
    let gone = false;
    const ask = () => sendJson<{ token: string }>("POST", `${at(session.id)}/token`, { origin: panelOrigin }).then((d) => !gone && setToken(d.token), () => !gone && setToken(null));
    void ask();
    const timer = setInterval(ask, TOKEN_EVERY_MS);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [session.id]);

  // The stage's size, for the frame's width and its scale.
  useEffect(() => {
    const el = stage.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => e && setBox({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [src, probe?.frame, anyway]);

  const frameOrigin = (() => {
    try {
      return src ? new URL(src).origin : null;
    } catch {
      return null;
    }
  })();
  const tell = (type: ParentType) => {
    const w = frame.current?.contentWindow;
    if (!w || !token || !frameOrigin) return;
    // Delivered only while the frame is still on the origin it was given.
    w.postMessage({ tag: PREVIEW_TAG, v: PREVIEW_VERSION, type, token }, frameOrigin);
  };

  // The frame's answers: only from our frame, from the origin it was given, with our token.
  useEffect(() => {
    const on = (e: MessageEvent) => {
      const m = fromFrame(e, { frame: frame.current?.contentWindow ?? null, origin: frameOrigin, token });
      if (!m) return;
      if (m.type === "ready") setCoop(true);
      if ((m.type === "ready" || m.type === "url") && m.url) {
        setDraft(m.url);
        void sendJson("PUT", at(session.id), { address: m.url }).catch(() => {});
      }
      if (m.type === "cancelled") setPicking(false);
      // An element is taken only while the person is picking: a page cannot fill the box by itself.
      if (m.type === "picked" && m.element && picking) {
        setPicking(false);
        if (!addPick(session.id, m.element)) setErr(t("develop.preview.max", { n: PICK_MAX }));
      }
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [frameOrigin, token, session.id, picking]);

  // After each load, say hello a few times; a page whose script answers can pick.
  useEffect(() => {
    if (!loaded || !token) return;
    const timers = HELLO_AT_MS.map((ms) => setTimeout(() => tell("hello"), ms));
    return () => timers.forEach(clearTimeout);
  }, [loaded, token, stamp, src]);
  useEffect(() => {
    if (!src || loaded) return;
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, [src, stamp, loaded]);

  /** Load `raw` in the frame: checked, kept for the session (`save`), added to the trail (`push`), its headers looked at first. */
  function go(raw: string, o: { view?: PreviewView | null; push?: boolean; save?: boolean } = {}) {
    const view = o.view === undefined ? info : o.view;
    const push = o.push ?? true;
    const c = checkAddress(raw, { spacePorts: view?.spacePorts ?? [], panelOrigin });
    if (!c.ok) {
      setErr(t(REASON_KEY[c.reason]));
      return;
    }
    setErr("");
    setDraft(c.url);
    setSrc(c.url);
    setStamp((n) => n + 1);
    setLoaded(false);
    setSlow(false);
    setCoop(false);
    setPicking(false);
    setAnyway(false);
    setProbe(null);
    setProbing(true);
    setTrail((tr) => {
      if (!push) return tr.list.length ? tr : { list: [c.url], at: 0 };
      const list = [...tr.list.slice(0, tr.at + 1), c.url].slice(-30);
      return { list, at: list.length - 1 };
    });
    if (o.save ?? true) void sendJson("PUT", at(session.id), { address: c.url }).catch(() => {});
    // Only the newest address's answer counts: a slower one is about a page no longer shown.
    const n = ++probes.current;
    getJson<ProbeResult>(`${at(session.id)}/probe?url=${encodeURIComponent(c.url)}&origin=${encodeURIComponent(panelOrigin)}`).then(
      (p) => n === probes.current && (setProbe(p), setProbing(false)),
      () => n === probes.current && (setProbe(null), setProbing(false)),
    );
  }
  const reload = () => {
    if (!src) return;
    setLoaded(false);
    setSlow(false);
    setCoop(false);
    setPicking(false);
    setStamp((n) => n + 1);
  };
  const move = (step: -1 | 1) => {
    if (coop) return tell(step < 0 ? "back" : "forward");
    const next = trail.at + step;
    const url = trail.list[next];
    if (!url) return;
    setTrail({ ...trail, at: next });
    go(url, { push: false });
  };
  const pick = () => {
    if (!coop) return setWhy(!why);
    if (picking) {
      tell("cancel");
      setPicking(false);
      return;
    }
    if (picks.length >= PICK_MAX) return setErr(t("develop.preview.max", { n: PICK_MAX }));
    setErr("");
    tell("pick");
    setPicking(true);
  };
  const pickSize = (s: Size) => {
    setSize(s);
    stored.set(SIZE_KEY, s);
  };

  const warning = src ? addressWarning(src, panelOrigin) : null;
  const refused = probe?.frame === "refused" && !anyway;
  const width = SIZES.find((s) => s.id === size)!.width ?? box.w;
  const scale = box.w > 0 && width > box.w ? box.w / width : 1;
  const app = info?.app;
  const appUrl = app ? withAccent(withLang(app.url, lang), "") : null;
  const scriptTag = `<script src="${panelOrigin}/_space/feedback.js" defer></script>`;

  return (
    <div className="dp-preview">
      <form
        className="dp-pv-bar"
        onSubmit={(e) => {
          e.preventDefault();
          go(draft);
        }}
      >
        <IconButton icon="back" label={t("develop.preview.back")} disabled={!coop && trail.at <= 0} onClick={() => move(-1)} />
        <IconButton icon="back" label={t("develop.preview.forward")} className="dp-pv-fwd" disabled={!coop && trail.at >= trail.list.length - 1} onClick={() => move(1)} />
        <IconButton icon="refresh" label={t("develop.preview.reload")} disabled={!src} onClick={reload} />
        <input className="dp-pv-address" type="text" inputMode="url" spellCheck={false} autoCapitalize="off" autoComplete="off" value={draft} placeholder={t("develop.preview.placeholder")} aria-label={t("develop.preview.address")} onChange={(e) => setDraft(e.target.value)} />
        <IconButton icon="popout" label={t("develop.preview.open")} disabled={!src} href={src ?? undefined} />
      </form>
      <div className="dp-pv-tools">
        <div className="dp-pv-sizes" role="group" aria-label={t("develop.preview.size")}>
          {SIZES.map((s) => (
            <button key={s.id} type="button" className={`dp-scope${size === s.id ? " on" : ""}`} aria-pressed={size === s.id} onClick={() => pickSize(s.id)}>
              {t(s.label)}
            </button>
          ))}
        </div>
        {app && appUrl && src !== appUrl && (
          <button type="button" className="dp-scope dp-pv-app" title={appUrl} onClick={() => go(appUrl)}>
            {t("develop.preview.app", { name: app.title })}
          </button>
        )}
        <button type="button" className={`dp-scope dp-pv-pick${picking ? " on" : ""}${coop ? "" : " off"}`} aria-disabled={!coop} aria-pressed={picking} aria-expanded={coop ? undefined : why} disabled={!src} title={coop ? t("develop.preview.pickTitle") : t("develop.preview.pickOff")} onClick={pick}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <circle cx="12" cy="12" r="7" />
            <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
          </svg>
          {picking ? t("develop.preview.picking") : picks.length ? t("develop.preview.pickN", { n: picks.length }) : t("develop.preview.pick")}
        </button>
      </div>
      <p className="dp-pv-desk dp-small">{t("develop.preview.desktopHint")}</p>
      {!coop && why && src && (
        <div className="dp-pv-note" role="note">
          <p>{t("develop.preview.pickWhy")}</p>
          <code className="dp-pv-code">{scriptTag}</code>
          <p className="dp-small">{t("develop.preview.pickHow")}</p>
        </div>
      )}
      {picks.length > 0 && (
        <p className="dp-pv-picked dp-small">
          {t("develop.preview.picked", { list: picks.map((p) => `‹${pickLabel(p).name}›`).join(" ") })}{" "}
          <button type="button" className="dp-pv-clear" onClick={() => setPicks(session.id, [])}>
            {t("develop.preview.clear")}
          </button>
        </p>
      )}
      {err && (
        <p className="develop-err dp-pad-x" role="alert">
          {err}
        </p>
      )}
      {warning && <p className="dp-pv-note dp-pv-warn">{t(warning === "elsewhere" ? "develop.preview.elsewhere" : "develop.preview.mixed")}</p>}
      {loadErr ? (
        <p className="develop-err dp-pad-x" role="alert">
          {loadErr}
        </p>
      ) : !src ? (
        <div className="dp-pad develop-quiet dp-pv-empty">
          <p className="develop-panel-title">{t("develop.preview.none")}</p>
          <p>{t("develop.preview.noneHint")}</p>
        </div>
      ) : refused && probe?.frame === "refused" ? (
        <div className="dp-pad dp-pv-refused" role="status">
          <p className="develop-panel-title">{t("develop.preview.refused")}</p>
          <p className="develop-quiet">{t("develop.preview.refusedBy", { header: probe.by === "x-frame-options" ? `X-Frame-Options: ${probe.value}` : `Content-Security-Policy: ${probe.value}` })}</p>
          <p className="dp-pv-actions">
            <a className="btn2 sm" href={src} target="_blank" rel="noopener noreferrer">
              <Glyph name="popout" size={13} /> {t("develop.preview.open")}
            </a>
            <button type="button" className="dp-pv-clear" onClick={() => setAnyway(true)}>
              {t("develop.preview.anyway")}
            </button>
          </p>
        </div>
      ) : probing ? (
        <p className="dp-pad develop-quiet dp-pv-refused">{t("develop.preview.opening")}</p>
      ) : (
        <div className="dp-pv-stage" ref={stage}>
          {slow && !loaded && (
            <p className="dp-pv-note dp-pv-slow" role="status">
              {t("develop.preview.slow")}{" "}
              <a href={src} target="_blank" rel="noopener noreferrer">
                {t("develop.preview.open")}
              </a>
            </p>
          )}
          <div className="dp-pv-sheet" style={{ width: width * scale, height: box.h }}>
            <iframe
              key={`${src}#${stamp}`}
              ref={frame}
              className="dp-pv-frame"
              src={src}
              title={t("develop.preview.frame")}
              referrerPolicy="no-referrer"
              // No navigating this page away, no reaching into it; the page keeps its own origin, storage and pop-ups.
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"
              allow="clipboard-write"
              style={{ width, height: scale ? box.h / scale : box.h, transform: scale < 1 ? `scale(${scale})` : undefined }}
              onLoad={() => {
                setLoaded(true);
                setSlow(false);
              }}
            />
          </div>
          {probe?.frame === "unknown" && !loaded && <p className="dp-pv-note dp-pv-foot dp-small">{t("develop.preview.unknown")}</p>}
        </div>
      )}
    </div>
  );
}
