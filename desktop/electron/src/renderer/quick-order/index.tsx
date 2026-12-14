/**
 * Quick Order's box (src/main/features/quick-order.ts): the screenshot (with Edit, back to the
 * screenshot editor, and × to remove it), a field for the order's words, Send. The client's own page, in the web panel's tokens and buttons (src/web/styles.css) and
 * the client's words (src/shared/strings/quick-order.ts); it draws what the main process sends
 * (`QuickOrderView`) and keeps only the words typed. Enter sends, Shift+Enter is a new line,
 * nothing while an input method composes; Esc closes.
 */
import "../../../../../src/web/styles.css";
import "./quick-order.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { BRAND } from "../../brand.ts";
import { type Key, t as clientT, type Vars } from "../../shared/i18n.ts";
import { canSend, MAX_ORDER, type QuickOrderBridge, type QuickOrderView } from "../../shared/quick-order.ts";

declare global {
  interface Window {
    quickOrder: QuickOrderBridge;
  }
}

const bridge = window.quickOrder;

const Close = () => (
  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
    <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);
const OrderGlyph = () => (
  <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 8h3l1.6-2.4h6.8L17 8h3v11H4z" />
      <circle cx="12" cy="13.2" r="3.4" />
    </g>
  </svg>
);
const Pencil = () => (
  <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
    <path d="M4 20l1-4.5L16 4.5a2.1 2.1 0 013 3L8 18.5z" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const Check = () => (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="currentColor" />
    <path d="M7.4 12.4l3 3 6.2-6.6" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

function Box() {
  const [v, setV] = useState<QuickOrderView | null>(null);
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const session = useRef(-1);
  const draft = useRef<string | undefined>(undefined);

  useEffect(() => bridge.onView(setV), []);
  useEffect(() => {
    if (!v) return;
    const root = document.documentElement;
    root.dataset.theme = v.dark ? "dark" : "light";
    root.style.colorScheme = v.dark ? "dark" : "light";
    root.dataset.platform = v.platform;
    root.lang = v.lang === "zh" ? "zh-CN" : "en";
    // A new box starts empty; a screenshot taken again keeps the words.
    if (v.session !== session.current) {
      session.current = v.session;
      setText(v.draft ?? "");
    } else if (v.draft !== undefined && v.draft !== draft.current) setText(v.draft);
    draft.current = v.draft;
  }, [v]);
  // The field takes the keyboard each time the box is shown.
  useEffect(() => {
    if (v) field.current?.focus();
  }, [v?.focus, v?.status]);

  // The window follows the card's height.
  useLayoutEffect(() => {
    const el = card.current;
    if (!el) return;
    const report = () => bridge.resize(Math.ceil(el.getBoundingClientRect().height));
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, [v === null]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        bridge.close();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  if (!v) return <div className="qo-card" ref={card} />;
  const t = (key: Key, vars: Vars = {}) => clientT(v.lang, key, vars);
  const space = v.space ?? "";
  const sending = v.phase === "sending";
  const kept = v.phase === "kept";
  const ready = v.status === "ready";
  const sendable = canSend({ status: v.status, phase: v.phase, text });
  const send = () => {
    if (sendable) bridge.send(text);
  };
  const blocked: string | null =
    v.status === "no-space"
      ? t("quickOrderNoSpace")
      : v.status === "signin"
        ? t("quickOrderSignIn", { space })
        : v.status === "offline"
          ? t("quickOrderOffline", { space })
          : v.status === "no-orders"
            ? t("quickOrderNoOrders", { space })
            : null;

  return (
    <div className={`qo-card${sending ? " sending" : ""}`} ref={card} role="dialog" aria-label={t("quickOrder")}>
      <header className="qo-head">
        <span className="qo-icon">
          <OrderGlyph />
        </span>
        <b className="qo-title">{space ? t("quickOrderTitle", { space }) : t("quickOrder")}</b>
        <button className="qo-x" title={t("quickOrderClose")} aria-label={t("quickOrderClose")} onClick={() => bridge.close()}>
          <Close />
        </button>
      </header>

      {v.picture && !kept && !blocked && (
        <div className="qo-shot">
          <img src={v.picture.src} alt="" style={{ aspectRatio: `${v.picture.width} / ${v.picture.height}` }} />
          {!sending && v.editable && (
            <button className="qo-edit" title={t("quickOrderEdit")} aria-label={t("quickOrderEdit")} onClick={() => bridge.edit()}>
              <Pencil />
              {t("quickOrderEditShort")}
            </button>
          )}
          {!sending && (
            <button className="qo-remove" title={t("quickOrderRemove")} aria-label={t("quickOrderRemove")} onClick={() => bridge.removePicture()}>
              <Close />
            </button>
          )}
        </div>
      )}
      {!v.picture && v.screenDenied && !kept && !blocked && (
        <div className="qo-notice warn">
          <p>{t("quickOrderScreenDenied", { brand: BRAND.name })}</p>
          <button className="btn2 sm ghost" onClick={() => bridge.screenSettings()}>
            {t("quickOrderOpenSettings")}
          </button>
        </div>
      )}
      {!v.picture && v.shotFailed && !kept && !blocked && (
        <div className="qo-notice warn">
          <p>{t("quickOrderShotFailed")}</p>
        </div>
      )}

      {kept ? (
        <div className="qo-kept" role="status">
          <span className="qo-kept-glyph">
            <Check />
          </span>
          <span className="qo-kept-text">{v.label ? t("quickOrderKept", { label: v.label }) : t("quickOrderKeptPlain")}</span>
          {v.canOpen && (
            <button className="btn2 sm ghost" onClick={() => bridge.open()}>
              {t("quickOrderOpen")}
            </button>
          )}
        </div>
      ) : blocked ? (
        <div className="qo-notice">
          <p>{blocked}</p>
          {(v.status === "no-space" || v.status === "signin") && (
            <button className="btn2 sm ghost" onClick={() => bridge.showMain()}>
              {t("quickOrderOpenWindow")}
            </button>
          )}
        </div>
      ) : (
        <>
          <textarea
            ref={field}
            className="qo-field"
            value={text}
            rows={3}
            maxLength={MAX_ORDER}
            autoFocus
            readOnly={sending}
            placeholder={v.status === "checking" ? t("quickOrderChecking", { space }) : t("quickOrderPlaceholder")}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              send();
            }}
          />
          <footer className="qo-foot">
            <span className={`qo-hint${v.phase === "failed" ? " error" : ""}`} role={v.phase === "failed" ? "alert" : undefined}>
              {v.phase === "failed" && v.error ? v.error : v.picture && !text.trim() && ready ? t("quickOrderNeedsWords") : t("quickOrderHint")}
            </span>
            <button className="btn2 sm primary qo-send" disabled={!sendable} onClick={send}>
              {sending ? t("quickOrderSending") : t("quickOrderSend")}
            </button>
          </footer>
        </>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Box />);
