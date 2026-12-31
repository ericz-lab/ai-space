/**
 * The permission helper's panel (src/main/features/permission-helper.ts): the app's icon to drag
 * into System Settings' list, with an arrow towards that window, one line of what to do and one for
 * an app that is listed but does not work; "Allowed" once it is, or Restart where Screen Recording
 * needs it. The client's own page, in the web panel's tokens (src/web/styles.css) and the client's
 * words (src/shared/strings/permission-helper.ts); it draws what the main process sends
 * (`PermissionHelperView`) and keeps nothing. The panel never has the keyboard: the main process
 * takes Esc while the pointer is over it.
 */
import "../../../../../src/web/styles.css";
import "./permission-helper.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { type Key, t as clientT, type Vars } from "../../shared/i18n.ts";
import type { PermissionHelperBridge, PermissionHelperView } from "../../shared/permission-helper.ts";

declare global {
  interface Window {
    permissionHelper: PermissionHelperBridge;
  }
}

const bridge = window.permissionHelper;

const Close = () => (
  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
    <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);
/** Points left; turned by its class for the other sides. */
const Arrow = () => (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
    <path d="M20 12H5M11 5.5L4.5 12l6.5 6.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const Check = () => (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="currentColor" />
    <path d="M7.4 12.4l3 3 6.2-6.6" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

function Panel() {
  const [v, setV] = useState<PermissionHelperView | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const over = useRef(false);

  useEffect(() => bridge.onView(setV), []);
  useLayoutEffect(() => {
    if (!v) return;
    const root = document.documentElement;
    root.dataset.theme = v.dark ? "dark" : "light";
    root.style.colorScheme = v.dark ? "dark" : "light";
    root.dataset.platform = "darwin";
    root.lang = v.lang === "zh" ? "zh-CN" : "en";
  }, [v]);
  const shown = !!v;
  useEffect(() => {
    const el = card.current;
    if (!el) return;
    const tell = () => bridge.resize(Math.ceil(el.getBoundingClientRect().height));
    const ro = new ResizeObserver(tell);
    ro.observe(el);
    tell();
    return () => ro.disconnect();
  }, [shown]);

  if (!v) return null;
  const t = (key: Key, vars: Vars = {}) => clientT(v.lang, key, { app: v.app, ...vars });
  const point = (on: boolean) => {
    if (over.current === on) return;
    over.current = on;
    bridge.over(on);
  };
  const title = t(v.kind === "screen" ? "permissionHelperScreen" : v.kind === "files" ? "permissionHelperFiles" : "permissionHelperAccessibility");
  return (
    <div className="ph-card" ref={card} role="dialog" aria-label={title} onPointerMove={() => point(true)} onPointerLeave={() => point(false)}>
      <header className="ph-head">
        <b className="ph-title">{title}</b>
        <button className="ph-x" title={t("permissionHelperClose")} aria-label={t("permissionHelperClose")} onClick={() => bridge.close()}>
          <Close />
        </button>
      </header>

      {v.phase === "drag" ? (
        <>
          <div className="ph-stage">
            {v.side && (
              <span className={`ph-arrow ${v.side}`}>
                <Arrow />
              </span>
            )}
            <div
              className="ph-app"
              draggable
              onDragStart={(e) => {
                // The system's own file drag instead of the page's (started by the main process).
                e.preventDefault();
                point(false);
                bridge.drag();
              }}
            >
              {v.icon ? <img src={v.icon} alt="" /> : <span className="ph-noicon" />}
              <span className="ph-name">{v.app}</span>
            </div>
          </div>
          <p className="ph-do">{t("permissionHelperDrag")}</p>
          <p className="ph-stale">{t(v.kind === "files" ? "permissionHelperFilesThen" : "permissionHelperStale")}</p>
        </>
      ) : (
        <div className="ph-allowed" role="status">
          <span className="ph-allowed-glyph">
            <Check />
          </span>
          <span className="ph-allowed-text">{t(v.phase === "restart" ? "permissionHelperRestart" : "permissionHelperAllowed")}</span>
        </div>
      )}
      {v.phase === "restart" && (
        <button className="btn2 sm primary ph-restart" onClick={() => bridge.restart()}>
          {t("permissionHelperRestartNow")}
        </button>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Panel />);
