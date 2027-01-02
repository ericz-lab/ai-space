import { type CSSProperties, type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { type BlockAction, type CardAction, isImgIcon, peerApi, type WidgetBlock, type WidgetInfo } from "./api.ts";
import { dateTime, relTime } from "./format.ts";
import { appHref, useDirectHref } from "./direct.ts";
import { type Key, localized, useLang, type Vars } from "./i18n.ts";
import { useAccentParam } from "./theme.ts";
import { type BlockCtx, Blocks, type Flash, isOutdated, txt } from "./widgets/WidgetBlocks.tsx";
import { onTabKeys } from "./Controls.tsx";
import { loadView, postWidget, saveView } from "./widgets/widget-interact.ts";
import { blockChanges } from "./widgets/widget-rules.ts";
import { Spinner } from "./States.tsx";
import { imeKey } from "./ime-keys.ts";

// The panel's building blocks: app and agent tiles with their hover pop-over, and widget cards.

export const STATUS: Record<string, Key> = { active: "status.active", paused: "status.paused", archived: "status.archived" };
export const HEALTH: Record<string, Key | undefined> = { ok: "status.up", down: "status.down", unknown: undefined };

export type DragProps = Partial<Record<"draggable" | "onDragStart" | "onDragOver" | "onDragEnd" | "data-drop", unknown>> | undefined;

/** An icon: a picture (its fallback when it fails to load, tried again when the icon changes), else the emoji or text itself, else the fallback. */
export function Icon({ icon, fallback }: { icon: string; fallback: string }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [icon]);
  if (isImgIcon(icon) && !broken) return <img src={icon} alt="" loading="lazy" onError={() => setBroken(true)} />;
  return <>{isImgIcon(icon) ? fallback : icon || fallback}</>;
}

export function Tile({
  icon,
  fallback,
  name,
  href,
  editing,
  onRemove,
  removeTitle,
  onOpen,
  onUse,
  showPop = true,
  dragProps,
  stale,
  corner,
  badge,
  ring,
  className,
  entry,
  children,
}: {
  icon: string;
  fallback: string;
  name: string;
  href?: string;
  editing: boolean;
  onRemove?: () => void;
  removeTitle?: string;
  onOpen?: () => void;
  /** Told on every open outside edit mode, link or not (the usage beacon); never delays the open. */
  onUse?: () => void;
  showPop?: boolean;
  dragProps?: DragProps;
  /** The peer is not answering: the entry is its last known state. */
  stale?: boolean;
  /** A small icon over the icon's bottom-right corner: the app an agent belongs to. */
  corner?: string;
  /** A count over the icon's top-right corner (the inbox's unread threads); hidden when empty. */
  badge?: { n: number; title: string };
  /** An agent's state drawn as a ring around its avatar (docs/panel.md#agent-state), and said in its accessible name. */
  ring?: { state: "working" | "waiting"; label: string };
  className?: string;
  /** The entry's key (`builtin:settings`, `app:notes`), on the tile as `data-entry` for whatever finds tiles without reading their words. */
  entry?: string;
  children?: ReactNode;
}) {
  // onOpen wins over href: agent tiles open the chat window; links move into the pop-over.
  const asLink = !!href && !editing && !onOpen;
  // Hide the pop-over once the tile is clicked (a pure :hover would keep it while the pointer rests there).
  const [popHidden, setPopHidden] = useState(false);
  const inner = (
    <>
      {editing && onRemove && (
        <button
          className="tile-del"
          title={removeTitle}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onRemove();
          }}
        >
          ✕
        </button>
      )}
      <span className={`tile-icon ${isImgIcon(icon) ? "" : "solid"}`}>
        <Icon icon={icon} fallback={fallback} />
        {corner && (
          <span className={`tile-corner ${isImgIcon(corner) ? "" : "solid"}`}>
            <Icon icon={corner} fallback="📦" />
          </span>
        )}
        {badge && badge.n > 0 && (
          <span className="tile-badge" title={badge.title}>
            {badge.n > 99 ? "99+" : badge.n}
          </span>
        )}
      </span>
      <span className="tile-name">{name}</span>
      {!editing && !popHidden && showPop && <div className="pop">{children}</div>}
    </>
  );
  const activate = () => {
    setPopHidden(true);
    if (!editing) onUse?.();
    if (!editing && onOpen) onOpen();
  };
  const common = {
    className: `tile${stale ? " stale" : ""}${className ? ` ${className}` : ""}${ring ? ` ${ring.state}` : ""}`,
    ...(entry ? { "data-entry": entry } : {}),
    ...(dragProps as object),
    onMouseLeave: () => setPopHidden(false),
    onClick: activate,
  };
  if (asLink)
    return (
      <a {...common} href={href} target="_blank" rel="noopener noreferrer">
        {inner}
      </a>
    );
  // A tile that opens a window is a button: it holds the remove button and the pop-over's links, so
  // it cannot be a <button> and takes the role, the tab stop and the keys instead. In edit mode a
  // click does nothing, so only the remove button stays in the tab order.
  const asButton = !editing && !!onOpen;
  return (
    <div
      {...common}
      {...(asButton && {
        role: "button",
        tabIndex: 0,
        "aria-label": [ring ? ring.label : name, ...(badge && badge.n > 0 ? [badge.title] : [])].join(", "),
        onKeyDown: (e: React.KeyboardEvent) => {
          if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
          e.preventDefault();
          if (!e.repeat) activate();
        },
      })}
    >
      {inner}
    </div>
  );
}

/**
 * A card whose source failed: the error, and a Reload button that reads that one widget again
 * (POST /refresh) without reloading the panel. No `onReload` (edit mode, the library, a peer's card): no button.
 */
export function WidgetError({ t, error, reloading, onReload }: { t: (key: Key, vars?: Vars) => string; error: string; reloading?: boolean; onReload?: () => void }) {
  return (
    <p className="widget-err" role="alert">
      <span>{t("common.loadFailed", { error })}</span>
      {onReload && (
        <button type="button" className="linkbtn widget-reload" disabled={reloading} aria-busy={reloading || undefined} onClick={onReload}>
          {reloading ? (
            <>
              <Spinner size="sm" />
              {t("widget.reloading")}
            </>
          ) : (
            t("widget.reload")
          )}
        </button>
      )}
    </p>
  );
}

/** What the widget area (WidgetArea.tsx) hands a card it lays out itself. */
export type CardFrame = {
  /** The card's box in the area: position and size, px. */
  style: CSSProperties;
  /** The size class its inner layout follows, from the drawn box rather than the stored size. */
  sizeClass: string;
  /** Edit mode: the resize handles, drawn inside the card. */
  handles?: ReactNode;
  /** Edit mode: the card's size in px, shown in the head (`W × H`). */
  readout?: string;
  /** Edit mode, while an edge is dragged: the readout is highlighted. */
  resizing?: boolean;
};

export function Widget({
  w,
  dragProps,
  theme,
  editing,
  frame,
  cardRef,
  onRemove,
  extra,
  onUpdate,
  preview,
}: {
  w: WidgetInfo;
  dragProps?: DragProps;
  theme: string;
  /** Edit mode: the card's controls are drawn and inert. */
  editing?: boolean;
  /** The card's box when the widget area lays it out (absent: the card is sized by its content, as in the library). */
  frame?: CardFrame;
  cardRef?: (el: HTMLDivElement | null) => void;
  /** Edit mode: removes the card from the screen (it stays in the library). */
  onRemove?: () => void;
  /** Controls at the end of the card's head (the library's Add button and size). */
  extra?: ReactNode;
  /** The card after an action or a refresh: the caller puts it in place of this one. Absent = no write-back controls work. */
  onUpdate?: (w: WidgetInfo) => void;
  /** A live preview (the library): every control is drawn and none responds. */
  preview?: boolean;
}) {
  const { lang, t } = useLang();
  const accent = useAccentParam();
  const direct = useDirectHref();
  const title = localized(lang, w).title;
  const embed = peerApi(w.peer, `/widgets/${encodeURIComponent(w.app)}/${encodeURIComponent(w.name)}/embed?theme=${theme}&lang=${lang}`);
  const link = w.link ? appHref(w.link, { lang, accent, direct }) : "";
  const size = frame?.sizeClass ?? w.size;
  const tall = size.endsWith("x2");
  // In edit mode and in the library the controls are drawn and inert; a peer's card has no
  // write-back controls at all (its hub strips them, and the card does not rely on that).
  const live = !editing && !onRemove && !preview && !extra;
  const acts = !w.peer;
  const actLive = live && acts && !!onUpdate;
  const views = w.ok && w.views && w.views.length > 1 ? w.views : undefined;
  const [viewId, setViewId] = useState(() => (views ? loadView(w.id, views.map((v) => v.id)) : undefined));
  const view = views ? (views.find((v) => v.id === viewId) ?? views[0]!) : undefined;
  const blocks: WidgetBlock[] | undefined = view ? view.blocks : w.ok ? w.blocks : undefined;
  const viewKey = view?.id ?? "";
  const hasBlocks = w.ok && !!blocks?.length;
  const choose = (id: string) => {
    setViewId(id);
    saveView(w.id, id);
  };

  // A value that changed between two payloads of the same view flashes once; not on first mount.
  const prev = useRef<{ key: string; blocks?: WidgetBlock[] } | undefined>(undefined);
  const [flash, setFlash] = useState<(Flash & { key: string }) | undefined>(undefined);
  useEffect(() => {
    const p = prev.current;
    prev.current = { key: viewKey, blocks };
    if (!p || p.key !== viewKey || !blocks || !p.blocks || p.blocks === blocks) return;
    const marks = blockChanges(p.blocks, blocks);
    if (!marks.some(Boolean)) return;
    setFlash((f) => ({ key: viewKey, n: (f?.n ?? 0) + 1, marks }));
  }, [blocks, viewKey]);
  // Cleared once played, so a later remount (another page of rows) does not play it again.
  useEffect(() => {
    if (!flash) return;
    const h = setTimeout(() => setFlash(undefined), 1300);
    return () => clearTimeout(h);
  }, [flash]);

  // Write-back: one action at a time; a check turns while it is on the way and back again when it fails.
  const [busy, setBusy] = useState<string | null>(null);
  const [ticked, setTicked] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [msg, setMsg] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [asking, setAsking] = useState<{ text: string; label: string; resolve: (ok: boolean) => void } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (!msg) return;
    const h = setTimeout(() => setMsg(null), msg.kind === "error" ? 6000 : 4000);
    return () => clearTimeout(h);
  }, [msg]);
  const fail = (error: string) => setMsg({ kind: "error", text: t("widget.actionFailed", { error }) });
  const ask = (a: BlockAction | CardAction) =>
    a.confirm ? new Promise<boolean>((resolve) => setAsking({ text: txt(a.confirm, lang), label: txt(a.label, lang), resolve })) : Promise.resolve(true);
  const answer = (ok: boolean) => {
    asking?.resolve(ok);
    setAsking(null);
  };
  const run = async (a: BlockAction | CardAction, value?: string): Promise<boolean> => {
    if (!actLive || busy) return false;
    setMsg(null);
    if (!(await ask(a))) return false;
    const settle = () =>
      setTicked((cur) => {
        const next = new Map(cur);
        next.delete(a.id);
        return next;
      });
    if (a.kind === "check") setTicked((cur) => new Map(cur).set(a.id, !a.done));
    setBusy(a.id);
    const r = await postWidget(w, "action", { action: a.id, ...(value === undefined ? {} : { value }), ...(a.kind === "check" ? { done: !a.done } : {}) });
    setBusy(null);
    if (a.kind === "check") settle();
    if (!r.ok) {
      fail(r.error);
      return false;
    }
    onUpdate!(r.widget);
    const m = typeof r.message === "string" || (r.message && typeof r.message === "object") ? txt(r.message as string | Record<string, string>, lang).slice(0, 200) : "";
    if (m) setMsg({ kind: "info", text: m });
    return true;
  };
  const refresh = async () => {
    if (!actLive || refreshing) return;
    setRefreshing(true);
    const r = await postWidget(w, "refresh");
    setRefreshing(false);
    if (r.ok) onUpdate!(r.widget);
    else fail(r.error);
  };
  const ctx: BlockCtx = { live, acts, actLive, busy, ticked, onAction: (a) => void run(a) };
  const cardActs = w.ok && acts ? (w.actions ?? []) : [];
  const input = cardActs.find((a) => a.kind === "input");
  const buttons = cardActs.filter((a) => a.kind === "button");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const v = draft.trim();
    if (!input || !v) return;
    if (await run(input, v)) setDraft("");
  };
  const asOf = w.ok ? w.asOf : undefined;
  const outdated = w.ok && isOutdated(w.asOf, w.staleAfterMs);
  return (
    <div
      ref={cardRef}
      className={`widget s${size}${frame ? " framed" : ""}${w.stale ? " stale" : ""}${hasBlocks ? " has-blocks" : ""}${frame?.resizing ? " resizing" : ""}`}
      style={frame?.style}
      data-widget={w.id}
      {...(dragProps as object)}
      title={w.stale ? t("widget.stale", { peer: w.peer ?? "" }) : undefined}
    >
      {onRemove && (
        <button
          className="tile-del"
          title={t("screens.unpin")}
          aria-label={t("screens.unpin")}
          draggable={false}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onRemove();
          }}
        >
          ✕
        </button>
      )}
      {/* The title stays quiet and leads to the app; the content is what the card is about. */}
      <div className="widget-head">
        <span className="widget-ico">
          <Icon icon={w.icon} fallback="📦" />
        </span>
        {link ? (
          <a className="widget-title" href={link} target="_blank" rel="noopener noreferrer">
            {title}
          </a>
        ) : (
          <span className="widget-title">{title}</span>
        )}
        {w.peer && <span className="widget-peer">{w.peer}</span>}
        {asOf &&
          (acts && onUpdate ? (
            <button
              type="button"
              className={`widget-asof widget-refresh${outdated ? " outdated" : ""}${refreshing ? " busy" : ""}`}
              title={`${dateTime(asOf, lang)} · ${t("widget.refresh")}`}
              aria-label={`${outdated ? t("widget.outdated", { time: relTime(asOf, lang) }) : relTime(asOf, lang)} · ${refreshing ? t("widget.refreshing") : t("widget.refresh")}`}
              disabled={!actLive}
              onClick={() => void refresh()}
            >
              <svg className="widget-refresh-ico" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5V5h-2.5" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              {outdated ? t("widget.outdated", { time: relTime(asOf, lang) }) : relTime(asOf, lang)}
            </button>
          ) : (
            <span className={`widget-asof${outdated ? " outdated" : ""}`} title={dateTime(asOf, lang)}>
              {outdated ? t("widget.outdated", { time: relTime(asOf, lang) }) : relTime(asOf, lang)}
            </span>
          ))}
        {frame?.readout && <span className="widget-size">{frame.readout}</span>}
        {extra && <span className="widget-extra">{extra}</span>}
      </div>
      {frame?.handles}
      {views && view && (
        <div
          className="widget-views"
          role="tablist"
          aria-label={t("widget.views")}
          onKeyDown={(e) => live && onTabKeys(e, (i) => choose(views[i]!.id))}
        >
          {views.map((v) => (
            <button key={v.id} type="button" role="tab" data-view={v.id} aria-selected={v.id === view.id} tabIndex={v.id === view.id ? 0 : -1} disabled={!live} onClick={() => choose(v.id)}>
              {txt(v.label, lang)}
            </button>
          ))}
        </div>
      )}
      {w.kind === "embed" ? (
        <iframe title={title} src={embed} sandbox="allow-scripts" loading="lazy" scrolling="no" />
      ) : w.ok && blocks?.length ? (
        <Blocks key={viewKey} blocks={blocks} size={size} fit={!!frame} ctx={ctx} flash={flash?.key === viewKey ? flash : undefined} />
      ) : w.ok ? (
        <div className="widget-list">
          {w.items.slice(0, tall ? 14 : 6).map((it, i) => (
            <a key={i} href={(it.url ? direct(it.url) : link) || undefined} target="_blank" rel="noopener noreferrer">
              <span className="wi-text">{it.text}</span>
              {it.time && <span className="wi-time">{relTime(it.time, lang)}</span>}
            </a>
          ))}
          {!w.items.length && <p className="widget-empty">{t("widget.empty")}</p>}
        </div>
      ) : (
        <WidgetError t={t} error={w.error} reloading={refreshing} onReload={actLive ? () => void refresh() : undefined} />
      )}
      {link && !hasBlocks && (
        <a className="widget-more" href={link} target="_blank" rel="noopener noreferrer">
          {t("widget.viewAll")}
        </a>
      )}
      {(cardActs.length > 0 || asking || msg || (acts && onUpdate)) && (
        <div className={`widget-foot${cardActs.length || asking ? " has-controls" : ""}`}>
          {asking ? (
            <div
              className="widget-confirm"
              role="group"
              aria-label={asking.text}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !imeKey(e)) {
                  e.stopPropagation();
                  answer(false);
                }
              }}
            >
              <span className="widget-confirm-text">{asking.text}</span>
              <button type="button" className="wa-btn" onClick={() => answer(false)}>
                {t("common.cancel")}
              </button>
              <button type="button" className="wa-btn danger" autoFocus onClick={() => answer(true)}>
                {asking.label}
              </button>
            </div>
          ) : (
            cardActs.length > 0 && (
              <div className="widget-actions">
                {input && (
                  <form className="wa-form" onSubmit={(e) => void submit(e)}>
                    <input
                      className="wa-input"
                      type="text"
                      value={draft}
                      maxLength={2000}
                      placeholder={txt(input.placeholder, lang) || txt(input.label, lang)}
                      aria-label={txt(input.label, lang)}
                      disabled={!actLive || busy !== null}
                      onChange={(e) => setDraft(e.target.value)}
                    />
                    <button type="submit" className={`wa-send${busy === input.id ? " busy" : ""}`} aria-label={txt(input.label, lang)} title={txt(input.label, lang)} disabled={!actLive || busy !== null || !draft.trim()}>
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M8 13V3M3.5 7.5L8 3l4.5 4.5" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                  </form>
                )}
                {buttons.map((a) => (
                  <button key={a.id} type="button" className={`wa-btn${busy === a.id ? " busy" : ""}`} disabled={!actLive || busy !== null} onClick={() => void run(a)}>
                    {txt(a.label, lang)}
                  </button>
                ))}
              </div>
            )
          )}
          <p className={`widget-msg${msg ? ` ${msg.kind}` : ""}`} role="status">
            {msg?.text ?? ""}
          </p>
        </div>
      )}
    </div>
  );
}
