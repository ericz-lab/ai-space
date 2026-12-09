import { useEffect, useRef, useState } from "react";
import { getJson, sendJson } from "../api.ts";
import { Glyph } from "../ChatToolRow.tsx";
import type { PanelProps } from "../DevelopPanels.tsx";
import { type Key, useLang, withLang } from "../i18n.ts";
import { withAccent } from "../theme.ts";
import { IconButton } from "../Window.tsx";
import { logsBlock, type NativeCommand, type NativeEvent, type NativeLog, type NativeShot, type NativeView } from "../../space/develop/preview-native.ts";
import { PICK_MAX, type PickedElement } from "../../space/develop/preview-protocol.ts";
import { cleanPick, pickLabel } from "../../space/develop/preview-rules.ts";
import type { PreviewView } from "../../space/develop/preview.ts";
import { addPick, offerImages, setConsoleNote, setPicks, usePicks } from "./picks.ts";
import { hostCall, hostTell, useNativeEvents, usePlacement } from "./preview-native.ts";

/**
 * The Preview tab inside the desktop client (docs/develop.md#preview,
 * docs/electron-desktop.md#the-develop-preview): the page is drawn by a view the client owns, laid
 * over this tab's stage, so any page shows (one that refuses to be framed too), its true address,
 * title and history are known, Pick works on every page (the client's picker in a world of its own,
 * the element cleaned by the same rules), Capture hands the composer a picture of it, and its
 * console errors and failed requests can go to the agent. Same session address, sizes and chips as
 * the framed tab (Preview.tsx).
 */

type Size = "phone" | "tablet" | "full";
const SIZES: { id: Size; width: number | null; label: Key }[] = [
  { id: "phone", width: 375, label: "develop.preview.phone" },
  { id: "tablet", width: 768, label: "develop.preview.tablet" },
  { id: "full", width: null, label: "develop.preview.full" },
];
const SIZE_KEY = "space.develop.previewSize";
const at = (id: number) => `/api/develop/sessions/${id}/preview`;

const REASON_KEY: Record<string, Key> = {
  empty: "develop.preview.err.empty",
  invalid: "develop.preview.err.invalid",
  scheme: "develop.preview.err.scheme",
  credentials: "develop.preview.err.credentials",
  "too-long": "develop.preview.err.invalid",
  "space-port": "develop.preview.err.spacePort",
  panel: "develop.preview.err.panel",
  space: "develop.preview.err.space",
  loopback: "develop.preview.err.loopback",
};

function storedSize(): Size {
  try {
    const s = localStorage.getItem(SIZE_KEY);
    return s === "phone" || s === "tablet" || s === "full" ? s : "full";
  } catch {
    return "full";
  }
}

const shotFile = (s: NativeShot): File => {
  const bin = atob(s.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], s.name, { type: s.mediaType });
};

export default function NativePreview({ session }: PanelProps) {
  const { t, lang } = useLang();
  const [info, setInfo] = useState<PreviewView | null>(null);
  const [view, setView] = useState<NativeView | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [size, setSize] = useState<Size>(storedSize);
  const [frozen, setFrozen] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<{ page: string; logs: NativeLog[] } | null>(null);
  const [menu, setMenu] = useState(false);
  const [lastPick, setLastPick] = useState<PickedElement | null>(null);
  const [sheet, setSheet] = useState<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const stage = useRef<HTMLDivElement>(null);
  const frozenImg = useRef<HTMLImageElement>(null);
  const picks = usePicks(session.id);
  const pressed = useRef(false);
  const saved = useRef("");
  const sizeWidth = SIZES.find((s) => s.id === size)!.width;

  // The session's view (made when it has none), and what it shows first: the address kept, else the app's own.
  useEffect(() => {
    let gone = false;
    setView(null);
    setInfo(null);
    getJson<PreviewView>(at(session.id))
      .then(async (v) => {
        if (gone) return;
        setInfo(v);
        const now = await hostCall<NativeView>("preview.show", session.id, { spacePorts: v.spacePorts });
        if (gone) return;
        setView(now);
        if (now.url) return setDraft(now.url);
        const first = v.address ?? (v.app ? withAccent(withLang(v.app.url, lang), "") : null);
        if (first) void go(first, false);
      })
      .catch((e: Error) => !gone && setErr(e.message));
    return () => {
      gone = true;
    };
  }, [session.id]);

  useNativeEvents(session.id, (e: NativeEvent) => {
    if ("view" in e) setView(e.view);
    else if ("picked" in e) {
      // The client's answer to this tab's press, cleaned here once more by the same rules as a frame's.
      if (!pressed.current) return;
      pressed.current = false;
      const el = cleanPick(e.picked);
      if (!el) return;
      setLastPick(el);
      if (!addPick(session.id, el)) setErr(t("develop.preview.max", { n: PICK_MAX }));
    } else if ("cancelled" in e) pressed.current = false;
    else if ("frozen" in e) setFrozen(e.frozen);
  });

  // The address field follows the page (unless the person is typing), and the session keeps it.
  useEffect(() => {
    if (!view?.url) return;
    if (!editing) setDraft(view.url);
    if (view.url !== saved.current && /^https?:/i.test(view.url)) {
      saved.current = view.url;
      void sendJson("PUT", at(session.id), { address: view.url }).catch(() => {});
    }
  }, [view?.url]);

  // The picture drawn while something covers the page: once it is on screen, the client takes the view off.
  useEffect(() => {
    if (!frozen) return;
    const img = frozenImg.current;
    let gone = false;
    const done = () => !gone && requestAnimationFrame(() => requestAnimationFrame(() => hostTell("preview.frozen", session.id)));
    if (img) img.decode().then(done, done);
    return () => {
      gone = true;
    };
  }, [frozen]);

  // The console list, read again as it grows while it is open.
  const counts = view?.counts ?? { error: 0, warning: 0, request: 0 };
  const total = counts.error + counts.warning + counts.request;
  useEffect(() => {
    if (!logsOpen) return;
    hostCall<{ page: string; logs: NativeLog[] }>("preview.logs", session.id).then(setLogs, () => setLogs(null));
  }, [logsOpen, total]);

  // Esc on the panel cancels picking too (inside the page the client's picker takes it).
  useEffect(() => {
    if (!view?.picking) return;
    const on = (e: KeyboardEvent) => {
      if (e.key === "Escape") void pick();
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [view?.picking]);

  // The stage's size, for the sheet's width at a phone's or a tablet's size.
  useEffect(() => {
    const el = stage.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => e && setBox({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [view?.url, view?.failed]);

  const shown = !!view?.url && !view.failed;
  usePlacement(shown ? sheet : null, session.id, sizeWidth);

  async function go(raw: string, typed: boolean) {
    setErr("");
    setNote("");
    try {
      const r = await hostCall<{ url: string }>("preview.go", session.id, raw, typed);
      setDraft(r.url);
    } catch (e) {
      const reason = (e as Error).message;
      setDraft(raw);
      setErr(REASON_KEY[reason] ? t(REASON_KEY[reason]) : reason);
    }
  }
  const command = (c: NativeCommand) => hostTell("preview.command", session.id, c);
  async function pick() {
    if (view?.picking) {
      pressed.current = false;
      return hostTell("preview.pick", session.id, false);
    }
    if (picks.length >= PICK_MAX) return setErr(t("develop.preview.max", { n: PICK_MAX }));
    setErr("");
    pressed.current = true;
    try {
      await hostCall("preview.pick", session.id, true);
    } catch {
      pressed.current = false;
    }
  }
  async function capture(selector: string | null) {
    setMenu(false);
    setErr("");
    try {
      const shot = await hostCall<NativeShot>("preview.capture", session.id, selector);
      offerImages(session.id, [shotFile(shot)]);
      setNote(t("develop.preview.captured"));
    } catch {
      setErr(t("develop.preview.captureFailed"));
    }
  }
  function sendLogs() {
    if (!logs?.logs.length) return;
    let host = "";
    try {
      host = new URL(logs.page).host;
    } catch {}
    setConsoleNote(session.id, { label: t("develop.preview.consoleChip", { host: host || "page", n: logs.logs.length }), block: logsBlock(logs.page, logs.logs) });
    setNote(t("develop.preview.consoleSent"));
  }
  const pickSize = (s: Size) => {
    setSize(s);
    try {
      localStorage.setItem(SIZE_KEY, s);
    } catch {
      /* private mode */
    }
  };

  const app = info?.app;
  const appUrl = app ? withAccent(withLang(app.url, lang), "") : null;
  const sheetW = sizeWidth && box.w ? Math.min(sizeWidth, box.w) : box.w;
  const lastName = lastPick ? pickLabel(lastPick).name : "";

  return (
    <div className="dp-preview dp-pv-native">
      <form
        className="dp-pv-bar"
        onSubmit={(e) => {
          e.preventDefault();
          setEditing(false);
          void go(draft, true);
        }}
      >
        <IconButton icon="back" label={t("develop.preview.back")} disabled={!view?.canGoBack} onClick={() => command("back")} />
        <IconButton icon="back" label={t("develop.preview.forward")} className="dp-pv-fwd" disabled={!view?.canGoForward} onClick={() => command("forward")} />
        {view?.loading ? <IconButton icon="stop" label={t("develop.preview.stop")} onClick={() => command("stop")} /> : <IconButton icon="refresh" label={t("develop.preview.reload")} disabled={!view?.url && !view?.failed} onClick={() => command("reload")} />}
        <input className="dp-pv-address" type="text" inputMode="url" spellCheck={false} autoCapitalize="off" autoComplete="off" value={draft} placeholder={t("develop.preview.placeholder")} aria-label={t("develop.preview.address")} title={view?.title || undefined} onFocus={() => setEditing(true)} onBlur={() => setEditing(false)} onChange={(e) => setDraft(e.target.value)} />
        <IconButton icon="popout" label={t("develop.preview.browser")} disabled={!view?.url} onClick={() => command("browser")} />
      </form>
      <div className="dp-pv-tools">
        <div className="dp-pv-sizes" role="group" aria-label={t("develop.preview.size")}>
          {SIZES.map((s) => (
            <button key={s.id} type="button" className={`dp-scope${size === s.id ? " on" : ""}`} aria-pressed={size === s.id} onClick={() => pickSize(s.id)}>
              {t(s.label)}
            </button>
          ))}
        </div>
        {app && appUrl && view?.url !== appUrl && (
          <button type="button" className="dp-scope dp-pv-app" title={appUrl} onClick={() => void go(appUrl, false)}>
            {t("develop.preview.app", { name: app.title })}
          </button>
        )}
        <button type="button" className={`dp-scope dp-pv-pick${view?.picking ? " on" : ""}`} aria-pressed={!!view?.picking} disabled={!shown} title={t("develop.preview.pickNative")} onClick={() => void pick()}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <circle cx="12" cy="12" r="7" />
            <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
          </svg>
          {view?.picking ? t("develop.preview.picking") : picks.length ? t("develop.preview.pickN", { n: picks.length }) : t("develop.preview.pick")}
        </button>
        <span className="dp-pv-menuwrap">
          <button type="button" className="dp-scope" aria-haspopup="menu" aria-expanded={menu} disabled={!shown} onClick={() => setMenu(!menu)}>
            {t("develop.preview.capture")}
          </button>
          {menu && (
            <span className="dp-pv-menu" role="menu">
              <button type="button" role="menuitem" onClick={() => void capture(null)}>
                {t("develop.preview.capturePage")}
              </button>
              <button type="button" role="menuitem" disabled={!lastPick} title={lastPick ? lastPick.selector : t("develop.preview.captureNone")} onClick={() => lastPick && void capture(lastPick.selector)}>
                {lastPick ? t("develop.preview.captureElement", { name: lastName }) : t("develop.preview.captureNone")}
              </button>
            </span>
          )}
        </span>
        <button type="button" className={`dp-scope dp-pv-console${logsOpen ? " on" : ""}`} aria-expanded={logsOpen} title={t("develop.preview.consoleTitle", { errors: counts.error, warnings: counts.warning, requests: counts.request })} onClick={() => setLogsOpen(!logsOpen)}>
          {t("develop.preview.console")}
          {total > 0 && <span className={`dp-badge${counts.error + counts.request > 0 ? " dp-pv-bad" : ""}`}>{total > 99 ? "99+" : total}</span>}
        </button>
        <button type="button" className="dp-scope" title={t("develop.preview.devtoolsTitle")} disabled={!view?.url} onClick={() => command("devtools")}>
          {t("develop.preview.devtools")}
        </button>
      </div>
      {logsOpen && (
        <div className="dp-pv-logs">
          <p className="dp-pv-actions">
            <button type="button" className="btn2 sm" disabled={!logs?.logs.length} onClick={sendLogs}>
              {t("develop.preview.consoleSend")}
            </button>
            <button type="button" className="dp-pv-clear" disabled={!logs?.logs.length} onClick={() => (hostTell("preview.clearLogs", session.id), setLogs(null))}>
              {t("develop.preview.consoleClear")}
            </button>
          </p>
          {logs?.logs.length ? (
            <ol>
              {logs.logs.map((l, i) => (
                <li key={`${l.at}-${i}`} className={`dp-pv-log ${l.kind}`}>
                  <span className="dp-pv-log-kind">{t(`develop.preview.log.${l.kind}` as Key)}</span>
                  <span className="dp-pv-log-text">
                    {l.status ? `${l.method ?? "GET"} ${l.status} ` : ""}
                    {l.text}
                  </span>
                  {l.source && <span className="dp-pv-log-src">{l.source}</span>}
                </li>
              ))}
            </ol>
          ) : (
            <p className="develop-quiet dp-small">{t("develop.preview.consoleEmpty")}</p>
          )}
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
      {note && !err && (
        <p className="dp-pv-note dp-small" role="status">
          {note}
        </p>
      )}
      {view?.failed ? (
        <div className="dp-pad dp-pv-refused" role="status">
          <p className="develop-panel-title">{t("develop.preview.failed")}</p>
          <p className="develop-quiet">{t("develop.preview.failedWhy", { error: view.failed })}</p>
          <p className="dp-pv-actions">
            <button type="button" className="btn2 sm" onClick={() => command("reload")}>
              <Glyph name="refresh" size={13} /> {t("develop.preview.reload")}
            </button>
          </p>
        </div>
      ) : !view?.url ? (
        <div className="dp-pad develop-quiet dp-pv-empty">
          <p className="develop-panel-title">{t("develop.preview.none")}</p>
          <p>{t("develop.preview.noneHint")}</p>
        </div>
      ) : (
        <div className="dp-pv-stage" ref={stage}>
          <div className="dp-pv-sheet dp-pv-host" ref={setSheet} style={{ width: sheetW || undefined, height: box.h || undefined }} aria-label={t("develop.preview.frame")} role="img">
            {frozen && <img ref={frozenImg} className="dp-pv-frozen" src={frozen} alt="" draggable={false} />}
          </div>
        </div>
      )}
    </div>
  );
}
