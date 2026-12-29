import { type ReactNode, useEffect, useRef, useState } from "react";
import { Glyph } from "../Glyph.tsx";
import { type Key, useLang } from "../i18n.ts";
import { StatusGlyph } from "../OrdersBits.tsx";
import { IconButton } from "../Window.tsx";
import { later } from "../later.tsx";
import { onTabKeys } from "../Controls.tsx";
import type { SessionView } from "./develop-api.ts";
import { STATE_GLYPH, STATE_KEYS } from "./develop-rules.ts";
import { type Centre, type CentreTab, CENTRE_TABS, SPLIT, clampSplit, paneOf } from "./centre-rules.ts";
import type { PanelProps } from "./DevelopPanels.tsx";
// Preview (docs/develop.md#preview)
import PreviewPanel from "./panels/Preview.tsx";

/**
 * The centre's tabs and its one split (docs/develop.md#the-centre; Orca's tab row and split, step 3
 * of docs/develop.md#taken-from-orca). The strip stands in the centre's head: the session's
 * conversation as its first tab (its state and title), then the terminal and the preview once
 * opened, + to open one, and Split. The panes hold every tab shown once, hidden while not shown, so
 * the conversation keeps its scroll and draft and the preview its page when another tab is picked;
 * a tab moving between panes is not drawn again either (one parent, placed by CSS order). A phone
 * shows the focused pane only.
 */

const TerminalPanel = later(() => import("./panels/Terminal.tsx"));

const LABEL: Record<CentreTab, Key> = { chat: "develop.ct.session", terminal: "develop.tab.terminal", preview: "develop.tab.preview" };
const ICON = { terminal: "bash", preview: "web" } as const;

export function CentreStrip({ session, centre, onPick, onOpen, onClose, onSplit }: {
  session: SessionView;
  centre: Centre;
  onPick: (tab: CentreTab) => void;
  onOpen: (tab: CentreTab) => void;
  onClose: (tab: CentreTab) => void;
  onSplit: () => void;
}) {
  const { t } = useLang();
  const [adding, setAdding] = useState(false);
  const addRef = useRef<HTMLDivElement>(null);
  const shut = CENTRE_TABS.filter((x) => !centre.open.includes(x));
  // The + menu closes on a click elsewhere or Escape, as the view options do.
  useEffect(() => {
    if (!adding) return;
    const away = (e: PointerEvent) => {
      if (!addRef.current?.contains(e.target as Node)) setAdding(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setAdding(false);
      addRef.current?.querySelector<HTMLElement>(".develop-ct-add")?.focus();
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", esc, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", esc, true);
    };
  }, [adding]);
  const shown = (x: CentreTab) => paneOf(centre, x);
  const active = (x: CentreTab) => (centre.right === null ? centre.left === x : (centre.focus === "left" ? centre.left : centre.right) === x);
  const name = (x: CentreTab) => (x === "chat" ? session.title || t("develop.untitled") : t(LABEL[x]));
  const onKey = (e: React.KeyboardEvent<HTMLElement>) => onTabKeys(e, (i) => onPick(centre.open[i]!));
  return (
    <div className="develop-ct">
      <div className="develop-ct-list" role="tablist" aria-label={t("develop.ct.strip")} onKeyDown={onKey}>
        {centre.open.map((x) => {
          const at = shown(x);
          const label = at && centre.right !== null ? t("develop.ct.pane", { name: name(x), side: t(at === "left" ? "develop.ct.left" : "develop.ct.right") }) : name(x);
          return (
            <span key={x} className={`develop-ct-tab${active(x) ? " on" : ""}${at ? " shown" : ""}`} data-tab={x}>
              <button type="button" role="tab" id={`develop-ct-${x}`} aria-selected={active(x)} aria-controls={`develop-cp-${x}`} tabIndex={active(x) ? 0 : -1} aria-label={label} title={label} onClick={() => onPick(x)}>
                {x === "chat" ? <StatusGlyph kind={STATE_GLYPH[session.state]} label={t(STATE_KEYS[session.state])} still /> : <Glyph name={ICON[x]} size={13} />}
                <span className="develop-ct-name">{x === "chat" ? <><span className="develop-ct-title">{name(x)}</span><span className="develop-ct-short">{t(LABEL.chat)}</span></> : name(x)}</span>
              </button>
              {x !== "chat" && (
                <button type="button" className="develop-ct-x" aria-label={t("develop.ct.close", { name: name(x) })} title={t("develop.ct.close", { name: name(x) })} onClick={() => onClose(x)}>
                  <Glyph name="close" size={9} weight={1.6} />
                </button>
              )}
            </span>
          );
        })}
      </div>
      {shut.length > 0 && (
        <div className="develop-ct-addwrap" ref={addRef}>
          <IconButton icon="plus" label={t("develop.ct.add")} className="develop-ct-add" pressed={adding} onClick={() => setAdding(!adding)} />
          {adding && (
            <div className="develop-ct-menu" role="menu" aria-label={t("develop.ct.add")}>
              {shut.map((x) => (
                <button key={x} type="button" role="menuitem" onClick={() => (setAdding(false), onOpen(x))}>
                  <Glyph name={ICON[x as "terminal" | "preview"]} size={13} /> {t(LABEL[x])}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <IconButton icon="split" label={t(centre.right === null ? "develop.ct.split" : "develop.ct.join")} pressed={centre.right !== null} className="develop-ct-split" onClick={onSplit} />
    </div>
  );
}

export function CentrePanes({ centre, chat, props, split, onSplitSize, onFocus }: {
  centre: Centre;
  /** The conversation, its bars and its message box. */
  chat: ReactNode;
  /** What the terminal's and the preview's bodies are given, as in the right panel. */
  props: PanelProps;
  /** The left pane's share while split. */
  split: number;
  onSplitSize: (f: number) => void;
  onFocus: (tab: CentreTab) => void;
}) {
  const { t } = useLang();
  const box = useRef<HTMLDivElement>(null);
  // A tab is drawn once it was shown, and kept while open (a terminal attaches, and takes the focus, when drawn).
  const [drawn, setDrawn] = useState<Set<CentreTab>>(() => new Set(["chat"]));
  const seen = [centre.left, centre.right].filter((x): x is CentreTab => x !== null);
  const sessionId = props.session.id;
  const was = useRef(sessionId);
  useEffect(() => {
    // Another session: only what its centre shows is drawn.
    if (was.current !== sessionId) {
      was.current = sessionId;
      return void setDrawn(new Set(["chat", ...seen]));
    }
    if (seen.some((x) => !drawn.has(x))) setDrawn((d) => new Set([...d, ...seen]));
  }, [sessionId, centre.left, centre.right]);
  const isSplit = centre.right !== null;
  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    const rect = box.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    el.setPointerCapture(e.pointerId);
    const at = (m: PointerEvent) => clampSplit((m.clientX - rect.left) / rect.width);
    const move = (m: PointerEvent) => box.current?.style.setProperty("--develop-split", `${at(m) * 100}%`);
    const up = (m: PointerEvent) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      onSplitSize(at(m));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  const nudge = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    onSplitSize(clampSplit(split + (e.key === "ArrowRight" ? 0.05 : -0.05)));
  };
  const body = (x: CentreTab) => (x === "chat" ? chat : x === "terminal" ? <TerminalPanel key={sessionId} {...props} /> : <PreviewPanel key={sessionId} {...props} />);
  return (
    <div ref={box} className={`develop-panes${isSplit ? ` split focus-${centre.focus}` : ""}`} style={{ "--develop-split": `${split * 100}%` } as React.CSSProperties}>
      {centre.open.filter((x) => drawn.has(x) || seen.includes(x)).map((x) => {
        const at = paneOf(centre, x);
        return (
          <div key={x} id={`develop-cp-${x}`} role="tabpanel" aria-labelledby={`develop-ct-${x}`} className={`develop-pane pane-${x}`} data-at={at ?? "none"} hidden={!at} onFocusCapture={() => at && onFocus(x)} onPointerDownCapture={() => at && onFocus(x)}>
            {body(x)}
          </div>
        );
      })}
      {isSplit && <div className="develop-split-resize" role="separator" aria-orientation="vertical" aria-label={t("develop.ct.resize")} aria-valuenow={Math.round(split * 100)} aria-valuemin={SPLIT.min * 100} aria-valuemax={SPLIT.max * 100} tabIndex={0} onPointerDown={drag} onDoubleClick={() => onSplitSize(SPLIT.initial)} onKeyDown={nudge} />}
    </div>
  );
}
