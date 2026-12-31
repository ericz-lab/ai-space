/**
 * Downloads in the window (src/main/features/downloads.ts): the bar's downloads button, there once
 * something was downloaded in this run, with a ring of the progress and the count while files
 * run; its list (name, size or progress, state; Open, Show in Folder, Cancel, Retry, Clear); a brief
 * notice in the bar when one starts and when it ends; and Settings › Downloads.
 *
 * The notice sits in the bar, beside the button, because an app's tab is a view drawn over the
 * window's page under the bar: a notice there would be hidden by it. The list is a card under the
 * button; over an app's tab the tab is a picture while it is open (frozen-tab.ts `useFrozenTab`).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type DownloadsView, type DownloadToast, type DownloadView, downloadsSummary, EMPTY_DOWNLOADS, formatBytes } from "../../shared/downloads.ts";
import type { Key } from "../../shared/i18n.ts";
import { space, useShell } from "./bridge.ts";
import { IconClose } from "./icons.tsx";
import { useFrozenTab } from "./frozen-tab.ts";
import "./downloads.css";

/** How long each notice stays (the pointer on it keeps it). */
const TOAST_MS: Record<DownloadToast["kind"], number> = { start: 3500, again: 5000, done: 6000, failed: 10000 };

const FAIL: Record<NonNullable<DownloadView["failure"]>, Key> = { folder: "downloadsFailFolder", network: "downloadsFailNetwork", server: "downloadsFailServer" };

export const IconDownload = ({ size = 16 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 2.4V10" />
    <path d="M4.8 7L8 10.2L11.2 7" />
    <path d="M3 12.8H13" />
  </svg>
);

export const useDownloads = (): DownloadsView => (useShell().s.features.downloads as DownloadsView | undefined) ?? EMPTY_DOWNLOADS;

/** The button in the bar, its notice and its list. */
export function DownloadsButton() {
  const { s, w } = useShell();
  const v = useDownloads();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  useFrozenTab(open && s.route.startsWith("/app/"));
  // Settings › Open the list when a download starts.
  const seenOpen = useRef(v.openSeq);
  useEffect(() => {
    if (v.openSeq === seenOpen.current) return;
    seenOpen.current = v.openSeq;
    setOpen(true);
  }, [v.openSeq]);
  // A notice for each new one the main process says (not one left from before the page loaded).
  const [toast, setToast] = useState<DownloadToast | null>(null);
  const [hold, setHold] = useState(false);
  const seenToast = useRef(v.toast?.seq ?? 0);
  useEffect(() => {
    if (!v.toast) return setToast(null);
    if (v.toast.seq === seenToast.current) return;
    seenToast.current = v.toast.seq;
    setToast(v.toast);
  }, [v.toast?.seq, !!v.toast]);
  useEffect(() => {
    if (!toast || hold) return;
    const id = setTimeout(() => setToast(null), TOAST_MS[toast.kind]);
    return () => clearTimeout(id);
  }, [toast, hold]);
  // A second click on the same file: the button says so too.
  const [pulse, setPulse] = useState(0);
  useEffect(() => {
    if (toast?.kind === "again") setPulse((n) => n + 1);
  }, [toast?.seq]);

  if (!v.items.length && !open) return null;
  const sum = downloadsSummary(v.items);
  const label = sum.running ? w.t("downloadsRunning", { n: sum.running }) : w.t("downloadsTitle");
  const item = toast ? v.items.find((d) => d.id === toast.id) : undefined;
  return (
    <div className="dk-dl">
      {toast && item && !open && <Toast toast={toast} item={item} onHold={setHold} onOpenList={() => (setToast(null), setOpen(true))} />}
      <div className="dk-tools">
      <button ref={btn} key={pulse} className={`dk-dl-btn${open ? " on" : ""}${sum.running ? " running" : ""}${pulse ? " pulse" : ""}`} onClick={() => setOpen((o) => !o)} title={label} aria-label={label} aria-haspopup="dialog" aria-expanded={open}>
        {sum.running > 0 && <Ring fraction={sum.fraction} />}
        <IconDownload />
        {sum.running > 0 && <b className="dk-dl-count">{sum.running > 9 ? "9+" : sum.running}</b>}
        {!sum.running && sum.failed > 0 && <i className="dk-dl-alert" />}
      </button>
      </div>
      {open && <DownloadsList anchor={btn} items={v.items} folderName={v.folderName} onClose={() => setOpen(false)} />}
    </div>
  );
}

/** The ring around the button: the share done, or a turning arc while a size is not known. */
function Ring({ fraction }: { fraction: number | null }) {
  const r = 12.5;
  const c = 2 * Math.PI * r;
  return (
    <svg className={`dk-dl-ring${fraction === null ? " spin" : ""}`} viewBox="0 0 30 30" aria-hidden="true">
      <circle className="track" cx="15" cy="15" r={r} />
      <circle className="bar" cx="15" cy="15" r={r} strokeDasharray={c} strokeDashoffset={fraction === null ? c * 0.72 : c * (1 - Math.max(0.03, fraction))} />
    </svg>
  );
}

function Toast({ toast, item, onHold, onOpenList }: { toast: DownloadToast; item: DownloadView; onHold: (h: boolean) => void; onOpenList: () => void }) {
  const { w } = useShell();
  const text =
    toast.kind === "start"
      ? w.t("downloadsStarting", { name: item.name })
      : toast.kind === "again"
        ? w.t("downloadsAgain", { name: item.asked })
        : toast.kind === "done"
          ? w.t("downloadsSavedToast", { name: item.name, folder: item.folder })
          : w.t("downloadsFailedToast", { name: item.name, why: w.t(FAIL[item.failure ?? "network"]) });
  return (
    <div className={`dk-dl-toast ${toast.kind}`} role="status" onPointerEnter={() => onHold(true)} onPointerLeave={() => onHold(false)}>
      <button className="dk-dl-toast-text" onClick={onOpenList} title={text}>
        <i className="dk-dl-toast-mark" aria-hidden="true" />
        <span>{text}</span>
      </button>
      {toast.kind === "done" && item.path && (
        <button className="btn2" onClick={() => void space.invoke("downloads.show", item.id)}>
          {w.t("downloadsShow")}
        </button>
      )}
      {toast.kind === "failed" && (
        <button className="btn2" onClick={() => void space.invoke("downloads.retry", item.id)}>
          {w.t("downloadsRetry")}
        </button>
      )}
    </div>
  );
}

/** The card under the button: every download of this run, newest first. */
function DownloadsList({ anchor, items, folderName, onClose }: { anchor: React.RefObject<HTMLButtonElement | null>; items: DownloadView[]; folderName: string; onClose: () => void }) {
  const { w } = useShell();
  const card = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ right: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (r) setAt({ right: Math.max(8, window.innerWidth - r.right - 4), top: r.bottom + 6 });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);
  // Escape, a click elsewhere, the window losing the focus close it.
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!card.current?.contains(t) && !anchor.current?.contains(t)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onClose();
      anchor.current?.focus();
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);
  return createPortal(
    <div ref={card} className="dk-dl-card" role="dialog" aria-label={w.t("downloadsTitle")} style={at ? { right: at.right, top: at.top } : { visibility: "hidden" }}>
      <div className="dk-dl-head">
        <b>{w.t("downloadsTitle")}</b>
        <button className="dk-dl-link" onClick={() => void space.invoke("downloads.folder")} title={folderName}>
          {w.t("downloadsOpenFolder")}
        </button>
      </div>
      <DownloadRows items={items} />
    </div>,
    document.body,
  );
}

/** Every download of this run, and Clear once one is over; also in the phone's sheet (Phone.tsx). */
export function DownloadRows({ items }: { items: DownloadView[] }) {
  const { w } = useShell();
  return (
    <>
      <ul className="dk-dl-items">
        {!items.length && <li className="dk-dl-empty">{w.t("downloadsEmpty")}</li>}
        {items.map((d) => (
          <Row key={d.id} d={d} />
        ))}
      </ul>
      {items.some((d) => d.state !== "running") && (
        <div className="dk-dl-foot">
          <button className="btn2" onClick={() => void space.invoke("downloads.clear")}>
            {w.t("downloadsClear")}
          </button>
        </div>
      )}
    </>
  );
}

function Row({ d }: { d: DownloadView }) {
  const { s, w } = useShell();
  const ext = (/\.([a-z0-9]{1,4})$/i.exec(d.name)?.[1] ?? "").toUpperCase();
  const size = d.total > 0 ? formatBytes(d.total) : d.received > 0 ? formatBytes(d.received) : "";
  const line =
    d.state === "running"
      ? d.total > 0
        ? `${w.t("downloadsOf", { received: formatBytes(d.received), total: formatBytes(d.total) })} · ${Math.floor((d.received / d.total) * 100)}%`
        : d.received > 0
          ? formatBytes(d.received)
          : w.t("downloadsWaiting")
      : d.state === "done"
        ? `${size} · ${w.t("downloadsSavedTo", { folder: d.folder })}`
        : d.state === "cancelled"
          ? w.t("downloadsCancelled")
          : cap(w.t(FAIL[d.failure ?? "network"]));
  const show = s.platform === "darwin" ? w.t("downloadsShowFinder") : w.t("downloadsShowFolder");
  const act = (c: "open" | "show" | "cancel" | "retry" | "clear") => () => void (c === "clear" ? space.invoke("downloads.clear", d.id) : space.invoke(`downloads.${c}`, d.id));
  return (
    <li className={`dk-dl-item ${d.state}`} data-download={d.id}>
      <span className="dk-dl-file" aria-hidden="true">
        {ext || "·"}
      </span>
      <span className="dk-dl-text">
        <b title={d.name}>{d.name}</b>
        {d.state === "running" && (
          <span className="dk-dl-bar">
            <i style={d.total > 0 ? { width: `${Math.max(2, Math.min(100, (d.received / d.total) * 100))}%` } : {}} className={d.total > 0 ? "" : "unknown"} />
          </span>
        )}
        <small className={d.state === "failed" ? "bad" : ""}>{line}</small>
      </span>
      <span className="dk-dl-actions">
        {d.state === "done" && (
          <>
            <button className="btn2" onClick={act("open")}>
              {w.t("downloadsOpen")}
            </button>
            <button className="dk-dl-x" onClick={act("show")} title={show} aria-label={show}>
              <IconFolder />
            </button>
          </>
        )}
        {d.state === "running" && (
          <button className="btn2" onClick={act("cancel")}>
            {w.t("downloadsCancel")}
          </button>
        )}
        {(d.state === "failed" || d.state === "cancelled") && (
          <button className="btn2" onClick={act("retry")}>
            {w.t("downloadsRetry")}
          </button>
        )}
        {d.state !== "running" && (
          <button className="dk-dl-x" onClick={act("clear")} title={w.t("downloadsRemove")} aria-label={w.t("downloadsRemove")}>
            <IconClose size={10} />
          </button>
        )}
      </span>
    </li>
  );
}

const IconFolder = () => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.2 4.4V12.2C2.2 12.7 2.6 13 3 13H13C13.4 13 13.8 12.7 13.8 12.2V6.2C13.8 5.8 13.4 5.4 13 5.4H8L6.6 3.6H3C2.6 3.6 2.2 4 2.2 4.4Z" />
    <circle cx="9.6" cy="9.2" r="1.7" />
    <path d="M10.9 10.5L12.2 11.8" />
  </svg>
);

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

export const DownloadsIcon = () => <IconDownload />;

/** Settings › Downloads. */
export function DownloadsPrefs() {
  const { s, w } = useShell();
  const v = useDownloads();
  const own = (s.settings.features.downloads ?? {}) as { folder?: string; ask?: boolean; openList?: boolean };
  const set = (patch: { ask?: boolean; openList?: boolean; folder?: null }) => void space.invoke("downloads.set", patch);
  return (
    <>
      <p className="setnote dk-lead">{w.t(s.phone ? "downloadsBodyPhone" : "downloadsBody")}</p>
      <div className="setcard">
        <div className="setrow dk-dl-folder">
          <span className="dk-conn-text">
            <b>{w.t("downloadsFolder")}</b>
            <small title={v.folder}>{v.folder}</small>
          </span>
          <span className="dk-conn-actions">
            {own.folder && (
              <button className="btn2" onClick={() => set({ folder: null })}>
                {w.t("downloadsReset")}
              </button>
            )}
            <button className="btn2" onClick={() => void space.invoke("downloads.pickFolder")}>
              {w.t("downloadsChange")}
            </button>
          </span>
        </div>
        {v.folderFromFlag && <p className="setnote">{w.t("downloadsDevFolder")}</p>}
        <label className="setrow">
          {w.t("downloadsAsk")}
          <input type="checkbox" role="switch" checked={!!own.ask} onChange={() => set({ ask: !own.ask })} />
        </label>
        <p className="setnote">{w.t("downloadsAskBody")}</p>
        {!s.phone && (
          <label className="setrow">
            {w.t("downloadsOpenList")}
            <input type="checkbox" role="switch" checked={!!own.openList} onChange={() => set({ openList: !own.openList })} />
          </label>
        )}
      </div>
      <p className="setnote dk-dl-limit">{w.t("downloadsLimit")}</p>
    </>
  );
}
