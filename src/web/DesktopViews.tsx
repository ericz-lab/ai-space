import { type CSSProperties, Fragment, type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fmtDuration, relTime } from "./format.ts";
import { Icon, type IconName, OsGlyph } from "./desktop-icons.tsx";
import type { PlayerInfo } from "./desktop-player.ts";
import {
  type DeskStatus,
  type Machine,
  type MachineState,
  type Prefs,
  type Quality,
  type RecentRow,
  type Scale,
  type SourceKind,
  type SourceRef,
  QUALITIES,
  SCALES,
  SPECIAL_KEYS,
  connectable,
  cursorCss,
  displayHint,
  encoderName,
  fmtRate,
  isVirtual,
  macProgram,
  offersLock,
  osOf,
  pictureSize,
  reasonKey,
  sameSource,
  sortWindows,
  sourceKinds,
  stateKey,
  stateTone,
  whereKey,
} from "./desktop-rules.ts";
import { type Key, useLang } from "./i18n.ts";
import { EmptyState, Loading, Notice, Spinner } from "./States.tsx";

// The Desktop window's drawing, driven by props only (Desktop.tsx owns the data, the sockets and the
// player; desktop-preview.tsx feeds the same components fixtures): the home with the machine cards
// and the recent sessions, and a session with its stage, toolbar, menus and the one card at a time
// (connecting, closed, passphrase) over the picture. Modelled on RustDesk's layout, in the panel's look.

export type MachineView = { machine: Machine; status?: DeskStatus; state: MachineState };

const ENABLE_LINE = "SPACE_DESKTOP_ENABLED=1";
const UNLOCK_LINE = "SPACE_DESKTOP_UNLOCK=1";
const QUALITY_KEY: Record<Quality, [Key, Key]> = {
  auto: ["desk.q.auto", "desk.qh.auto"],
  full: ["desk.q.full", "desk.qh.full"],
  sharp: ["desk.q.sharp", "desk.qh.sharp"],
  balanced: ["desk.q.balanced", "desk.qh.balanced"],
  smooth: ["desk.q.smooth", "desk.qh.smooth"],
};
const SCALE_KEY: Record<Scale, Key> = { fit: "desk.scale.fit", fill: "desk.scale.fill", native: "desk.scale.native" };

// ---------------------------------------------------------------- menus

type ItemKind = "radio" | "check" | "action";

function MenuItem({ kind, checked, label, hint, disabled, title, onSelect }: { kind: ItemKind; checked?: boolean; label: string; hint?: string; disabled?: boolean; title?: string; onSelect: () => void }) {
  return (
    <button
      type="button"
      className="desk-mi"
      title={title}
      role={kind === "radio" ? "menuitemradio" : kind === "check" ? "menuitemcheckbox" : "menuitem"}
      aria-checked={kind === "action" ? undefined : !!checked}
      disabled={disabled}
      onClick={onSelect}
    >
      <span className="desk-mi-mark">{kind !== "action" && checked ? <Icon name="check" size={14} /> : null}</span>
      <span className="desk-mi-text">
        <span>{label}</span>
        {hint && <small>{hint}</small>}
      </span>
    </button>
  );
}

const MenuGroup = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="desk-mg" role="group" aria-label={label}>
    <p className="desk-mg-label" aria-hidden="true">
      {label}
    </p>
    {children}
  </div>
);

/**
 * A menu's panel: keyboard reachable (the first item takes the focus, the arrows move, Escape closes
 * and gives the focus back to its button), closed by a press outside it and its button.
 */
function MenuPanel({ label, anchor, onClose, className, style, children, panelRef }: { label: string; anchor: RefObject<HTMLElement | null>; onClose: () => void; className?: string; style?: CSSProperties; children: ReactNode; panelRef?: RefObject<HTMLDivElement | null> }) {
  const own = useRef<HTMLDivElement>(null);
  const ref = panelRef ?? own;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("[role^=menuitem]:not(:disabled)")?.focus({ preventScroll: true });
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !anchor.current?.contains(t)) closeRef.current();
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, []);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
      anchor.current?.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const items = [...(ref.current?.querySelectorAll<HTMLElement>("[role^=menuitem]:not(:disabled)") ?? [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
    items[next]!.focus();
  };
  return (
    <div ref={ref} className={`desk-menu${className ? ` ${className}` : ""}`} role="menu" aria-label={label} style={style} onKeyDown={onKeyDown}>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- home

export type HomeProps = {
  machines: MachineView[] | null;
  error?: string;
  recent: RecentRow[];
  prefsOf: (machine: string) => Prefs;
  onPrefs: (machine: string, p: Prefs) => void;
  onConnect: (machine: string) => void;
  onRetry: () => void;
  /** The preview opens a card's options or its "how to turn it on" from the start. */
  initialOptions?: string;
  initialHowTo?: string;
};

export function DesktopHome(p: HomeProps) {
  const { lang, t } = useLang();
  const ms = p.machines ?? [];
  const byName = new Map(ms.map((m) => [m.machine.name, m]));
  const none = p.machines !== null && !ms.some((m) => connectable(m.state));
  return (
    <div className="desk-home">
      <div className="desk-scroll">
        {p.error ? (
          <Notice tone="danger" action={{ label: t("desk.retry"), onClick: p.onRetry }}>
            {t("desk.loadFailed", { why: p.error })}
          </Notice>
        ) : p.machines === null ? (
          <Loading label={t("common.loading")} />
        ) : null}
        {none && !p.error && <EmptyState icon={<OsGlyph os="unknown" size={28} />} title={t("desk.empty1")} hint={t("desk.empty2")} />}
        {ms.length > 0 && (
          <section className="desk-sec" aria-labelledby="desk-machines">
            <h3 className="desk-h" id="desk-machines">
              {t("desk.machines")}
            </h3>
            <ul className="desk-grid">
              {ms.map((m) => (
                <MachineCard key={m.machine.name} view={m} prefs={p.prefsOf(m.machine.name)} onPrefs={(x) => p.onPrefs(m.machine.name, x)} onConnect={() => p.onConnect(m.machine.name)} initialOptions={p.initialOptions === m.machine.name} initialHowTo={p.initialHowTo === m.machine.name} />
              ))}
            </ul>
          </section>
        )}
        {p.machines !== null && !p.error && (
          <section className="desk-sec" aria-labelledby="desk-recent">
            <h3 className="desk-h" id="desk-recent">
              {t("desk.recent")}
            </h3>
            {p.recent.length ? (
              <ul className="desk-recent">
                {p.recent.map((r) => {
                  const v = byName.get(r.machine);
                  const ok = !!v && connectable(v.state);
                  const why = reasonKey(r.reason);
                  const whyText = r.endedAt === undefined ? "" : t(why.key);
                  return (
                    <li key={`${r.machine}/${r.id}`}>
                      <button type="button" className="desk-rrow" disabled={!ok} onClick={() => p.onConnect(r.machine)} title={ok ? t("desk.connectTo", { name: r.machine }) : undefined}>
                        <span className="desk-ros">
                          <OsGlyph os={osOf(v?.status?.platform)} size={18} />
                        </span>
                        <span className="desk-rmain">
                          <b>{r.machine}</b>
                          <span className="desk-rmeta">
                            {relTime(r.startedAt, lang)} · {r.endedAt !== undefined ? fmtDuration(r.endedAt - r.startedAt, lang) : t("desk.ongoing")}
                          </span>
                        </span>
                        <span className="desk-rwhy" title={why.detail}>
                          {whyText}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <EmptyState small title={t("desk.noRecent")} />
            )}
          </section>
        )}
        <p className="desk-foot">{t("desk.securityNote")}</p>
      </div>
    </div>
  );
}

function MachineCard({ view, prefs, onPrefs, onConnect, initialOptions, initialHowTo }: { view: MachineView; prefs: Prefs; onPrefs: (p: Prefs) => void; onConnect: () => void; initialOptions?: boolean; initialHowTo?: boolean }) {
  const { t } = useLang();
  const { machine: m, status: st, state } = view;
  const [opts, setOpts] = useState(!!initialOptions);
  const [copied, setCopied] = useState<string | null>(null);
  const optsBtn = useRef<HTMLButtonElement>(null);
  const can = connectable(state);
  // A virtual screen is not the one at the machine: it is never the screen being looked at.
  const virtual = isVirtual(st);
  // This machine, seen from a panel on it: connecting would show the screen inside itself. Still possible
  // (a second monitor, a test), just not the obvious action.
  const here = !m.peer && st?.here === true && !virtual;
  const where = whereKey(m);
  const whereLine = [where ? t(where) : "", virtual ? t("desk.virtual") : ""].filter(Boolean).join(" · ");
  const qualities = st?.qualities?.length ? QUALITIES.filter((q) => st.qualities!.includes(q)) : [];
  const hostViewOnly = st?.viewOnly === true;
  const copy = (line: string) => {
    void navigator.clipboard
      ?.writeText(line)
      .then(() => {
        setCopied(line);
        setTimeout(() => setCopied(null), 1500);
      })
      .catch(() => {});
  };
  return (
    <li
      className={`desk-card${can && !here ? " can" : ""}${here ? " here" : ""}`}
      data-state={state}
      onClick={(e) => {
        // The card is one big target for Connect; its own controls keep their clicks. Not for the screen being looked at.
        if (can && !here && !(e.target as HTMLElement).closest("button, summary, details, a, input, .desk-menu")) onConnect();
      }}
    >
      <div className="desk-card-top">
        <span className="desk-os" data-os={osOf(st?.platform)}>
          <OsGlyph os={osOf(st?.platform)} size={24} />
        </span>
        <div className="desk-card-id">
          <b title={m.name}>{m.name}</b>
          {whereLine && <span>{whereLine}</span>}
        </div>
        {can && (
          <div className="desk-card-opts">
            <button ref={optsBtn} type="button" className="chat-hbtn desk-more" aria-label={t("desk.options", { name: m.name })} title={t("desk.options", { name: m.name })} aria-haspopup="menu" aria-expanded={opts} onClick={() => setOpts((o) => !o)}>
              <Icon name="more" size={16} />
            </button>
            {opts && (
              <MenuPanel label={t("desk.options", { name: m.name })} anchor={optsBtn} onClose={() => setOpts(false)} className="desk-card-menu">
                {qualities.length > 0 && (
                  <MenuGroup label={t("desk.quality")}>
                    {qualities.map((q) => (
                      <MenuItem key={q} kind="radio" checked={prefs.quality === q} label={t(QUALITY_KEY[q][0])} hint={t(QUALITY_KEY[q][1])} onSelect={() => onPrefs({ ...prefs, quality: q })} />
                    ))}
                  </MenuGroup>
                )}
                <MenuItem kind="check" checked={prefs.viewOnly || hostViewOnly} disabled={hostViewOnly} label={t("desk.viewOnly")} hint={hostViewOnly ? t("desk.viewOnlyHost") : t("desk.viewOnlyHint")} onSelect={() => onPrefs({ ...prefs, viewOnly: !prefs.viewOnly })} />
              </MenuPanel>
            )}
          </div>
        )}
      </div>
      <p className={`desk-state tone-${stateTone(state)}`}>
        <i aria-hidden="true" />
        {t(stateKey[state])}
        {can && (prefs.viewOnly || hostViewOnly) && <span className="desk-tag">{t("desk.viewOnly")}</span>}
      </p>
      {here && can && (
        <p className="desk-card-note desk-here">
          <b>{t("desk.here")}</b> {t("desk.hereHint")}
        </p>
      )}
      {state === "lockedManual" && <p className="desk-card-note">{t("desk.lockedHint")}</p>}
      {state === "unsupported" && <p className="desk-card-note">{t("desk.unsupportedText")}</p>}
      {state === "off" && (
        <details className="desk-howto" open={initialHowTo || undefined}>
          <summary>{t("desk.howTo")}</summary>
          <p>{t("desk.howToText", { name: m.name })}</p>
          {[ENABLE_LINE, ...(st?.platform === "linux" ? [UNLOCK_LINE] : [])].map((line) => (
            <Fragment key={line}>
              {line === UNLOCK_LINE && <p>{t("desk.howToUnlock")}</p>}
              <div className="desk-code">
                <code>{line}</code>
                <button type="button" className="chat-hbtn desk-copy" aria-label={copied === line ? t("desk.copied") : t("desk.copy")} title={copied === line ? t("desk.copied") : t("desk.copy")} onClick={() => copy(line)}>
                  <Icon name={copied === line ? "check" : "copy"} size={14} />
                </button>
              </div>
            </Fragment>
          ))}
          {st?.platform === "darwin" && (
            <>
              <p>{t("desk.howToMacGrant", { program: macProgram(st) })}</p>
              <p>{t("desk.howToMacSwift")}</p>
            </>
          )}
          {!!st?.missing.length && (
            <>
              <p>{t("desk.missingTitle")}</p>
              <ul className="desk-missing">
                {st.missing.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </>
          )}
        </details>
      )}
      {can && (
        <div className="desk-card-foot">
          <button type="button" className={`btn2${here ? "" : " primary"} desk-connect`} onClick={onConnect} aria-label={t("desk.connectTo", { name: m.name })}>
            {here ? t("desk.connectAnyway") : t("desk.connect")}
          </button>
        </div>
      )}
    </li>
  );
}

// ---------------------------------------------------------------- session

export type Overlay = { kind: "connecting"; waiting: boolean; slow: boolean } | { kind: "closed"; reason?: string } | { kind: "pass"; error?: string } | null;
export type MenuName = "display" | "keyboard";
/** A view inside the Display menu: the list of the host's windows. */
export type SubMenu = "windows";

export type SessionProps = {
  machine: MachineView;
  info: PlayerInfo | null;
  /** The picture's size (kept through a reconnection), null before the first one. */
  picture: { w: number; h: number } | null;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  /** The image the player moves to the host's pointer (docs/desktop.md#the-cursor). */
  cursorRef?: RefObject<HTMLImageElement | null>;
  rootRef?: RefObject<HTMLDivElement | null>;
  prefs: Prefs;
  onPrefs: (p: Prefs) => void;
  overlay: Overlay;
  reconnecting: boolean;
  toast: string | null;
  fullscreen: boolean;
  /** Offer "⌘ as Ctrl" (a Mac viewer on a host that is not a Mac). */
  offerMeta: boolean;
  onCancel: () => void;
  onReconnect: () => void;
  onBack: () => void;
  onPass: (pass: string) => void;
  onQuality: (q: Quality) => void;
  onMode: (m: "video" | "pictures") => void;
  /** Ask the host for its displays and windows; pick one (hosts that offer sources only). */
  onSources: () => void;
  onSource: (ref: SourceRef) => void;
  onCombo: (codes: string[]) => void;
  onPaste: () => void;
  onLock: () => void;
  onFullscreen: () => void;
  onDisconnect: () => void;
  /** The preview opens a menu (and the windows' list in it), collapses the bar or shows the canvas focused from the start. */
  initialMenu?: MenuName;
  initialSub?: SubMenu;
  initialCollapsed?: boolean;
};

/** A cursor of a small ring, for a host that draws its own pointer into the picture: ours only marks the spot. */
const DOT_CURSOR = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><circle cx="6" cy="6" r="3.2" fill="#fff" stroke="#000" stroke-opacity=".55" stroke-width="1.4"/></svg>')}") 6 6, crosshair`;

export function DesktopSession(p: SessionProps) {
  const { t } = useLang();
  const stageRef = useRef<HTMLDivElement>(null);
  const ownRoot = useRef<HTMLDivElement>(null);
  const rootRef = p.rootRef ?? ownRoot;
  const [stage, setStage] = useState({ w: 0, h: 0 });
  const [focused, setFocused] = useState(false);
  const [menu, setMenu] = useState<MenuName | null>(p.initialMenu ?? null);
  const [barAway, setBarAway] = useState(false);
  const awayTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const info = p.info;
  const open = info?.state === "open";
  const inputAllowed = open && info.input && !p.prefs.viewOnly;

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStage({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // In fullscreen the bar steps aside after 2 s without the pointer near the top, and comes back
  // when the pointer reaches it. An open menu keeps it.
  const armAway = () => {
    clearTimeout(awayTimer.current);
    awayTimer.current = setTimeout(() => setBarAway(true), 2000);
  };
  useEffect(() => {
    if (!p.fullscreen) {
      clearTimeout(awayTimer.current);
      setBarAway(false);
      return;
    }
    armAway();
    return () => clearTimeout(awayTimer.current);
  }, [p.fullscreen]);
  useEffect(() => {
    if (menu) {
      clearTimeout(awayTimer.current);
      setBarAway(false);
    } else if (p.fullscreen) armAway();
  }, [menu]);
  const onPointerMove = (e: React.PointerEvent) => {
    if (!p.fullscreen || menu) return;
    const top = rootRef.current?.getBoundingClientRect().top ?? 0;
    if (e.clientY - top < 64) {
      clearTimeout(awayTimer.current);
      setBarAway(false);
    } else if (!barAway) armAway();
  };

  const pic = p.picture;
  const size = pic ? pictureSize(stage, pic, p.prefs.scale) : null;
  const showPicture = !!pic && (!!info?.drawn || p.reconnecting || p.overlay?.kind === "closed");
  const name = p.machine.machine.name;
  const where = whereKey(p.machine.machine) ?? (info?.path === "channel" || p.machine.machine.peer ? "desk.where.hub" : undefined);
  const frameW = info?.frameWidth ?? info?.width;
  const frameH = info?.frameHeight ?? info?.height;
  // The screen's own size, then what arrives when the host scaled it: "2880×1800 → 1920×1200".
  const scaledFrom = info?.sourceWidth && info.sourceHeight && (info.sourceWidth !== frameW || info.sourceHeight !== frameH) ? `${info.sourceWidth}×${info.sourceHeight} → ` : "";
  // What the viewer draws per second, measured here; the host's count of frames sent until the first measure.
  const fps = info?.drawnFps ?? info?.fps;
  const chip =
    p.prefs.stats && open && info.mode
      ? [
          frameW ? `${scaledFrom}${frameW}×${frameH}` : "",
          info.quality ? t(QUALITY_KEY[info.quality][0]) : "",
          [info.mode === "video" ? t("desk.video") : t("desk.pictures"), info.mode === "video" ? encoderName(info.encoder) : "JPEG"].filter(Boolean).join(" "),
          fps !== undefined ? `${fps} fps` : "",
          info.kbps !== undefined ? fmtRate(info.kbps) : "",
          typeof info.delayMs === "number" ? t("desk.delay", { ms: info.delayMs }) : "",
          where ? t(where) : "",
          isVirtual(p.machine.status) ? t("desk.virtual") : "",
          // Which path the frames take, as the host said it; only where the host offered the UDP path.
          info.via === "udp" ? t("desk.via.udp", { route: info.udpRoute ?? "" }).trim() : info.viaReason ? t("desk.via.wsWhy", { why: info.viaReason }) : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
  const hint = inputAllowed && !!info?.drawn && !focused && !p.overlay && !menu;
  // The host's own pointer shape at the viewer's pointer, sized as the picture shows it; the ring until
  // the first shape comes, and for a host that draws the pointer into the picture.
  const cursor = inputAllowed ? (info.shape && info.width && size ? cursorCss(info.shape, size.w / info.width) : DOT_CURSOR) : undefined;

  return (
    <div ref={rootRef} className={`desk-session${p.fullscreen ? " fs" : ""}`} onPointerMove={onPointerMove}>
      <div ref={stageRef} className={`desk-stage scale-${p.prefs.scale}${p.overlay ? " dim" : ""}`}>
        <canvas
          ref={p.canvasRef}
          className={`desk-canvas${showPicture ? "" : " hidden"}${inputAllowed ? " input" : ""}${focused ? " focused" : ""}`}
          style={size ? { width: `${size.w}px`, height: `${size.h}px`, ...(cursor ? { cursor } : {}) } : undefined}
          tabIndex={0}
          aria-label={t("desk.screenOf", { name })}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
        <img ref={p.cursorRef} className="desk-cursor" alt="" aria-hidden="true" draggable={false} />
      </div>
      {!p.overlay && (open || p.reconnecting) && (
        <DesktopToolbar
          name={name}
          info={info}
          prefs={p.prefs}
          onPrefs={p.onPrefs}
          qualities={p.machine.status?.qualities}
          sourceKinds={sourceKinds(p.machine.status)}
          program={macProgram(p.machine.status)}
          offerMeta={p.offerMeta}
          menu={menu}
          setMenu={setMenu}
          away={barAway}
          fullscreen={p.fullscreen}
          reconnecting={p.reconnecting}
          canLock={offersLock(p.machine.status)}
          initialCollapsed={p.initialCollapsed}
          initialSub={p.initialSub}
          onQuality={p.onQuality}
          onMode={p.onMode}
          onSources={p.onSources}
          onSource={p.onSource}
          onCombo={p.onCombo}
          onPaste={p.onPaste}
          onLock={p.onLock}
          onFullscreen={p.onFullscreen}
          onDisconnect={p.onDisconnect}
        />
      )}
      {chip && !p.overlay && <p className="desk-info">{chip}</p>}
      {!p.overlay && (
        <div className="desk-chips" aria-live="polite">
          {p.toast && <p className="desk-chip">{p.toast}</p>}
          {p.reconnecting && (
            <p className="desk-chip">
              <Spinner size="sm" />
              {t("desk.reconnecting")}
            </p>
          )}
          {hint && !p.toast && !p.reconnecting && <p className="desk-chip quiet">{t("desk.clickToControl")}</p>}
        </div>
      )}
      {p.overlay && <SessionCard overlay={p.overlay} name={name} onCancel={p.onCancel} onReconnect={p.onReconnect} onBack={p.onBack} onPass={p.onPass} />}
    </div>
  );
}

function SessionCard({ overlay, name, onCancel, onReconnect, onBack, onPass }: { overlay: NonNullable<Overlay>; name: string; onCancel: () => void; onReconnect: () => void; onBack: () => void; onPass: (p: string) => void }) {
  const { t } = useLang();
  const [pass, setPass] = useState("");
  if (overlay.kind === "connecting")
    return (
      <div className="desk-card-wrap">
        <div className="desk-sheet" role="status" aria-live="polite">
          <Spinner size="lg" className="desk-spin" />
          <b className="desk-sheet-name">{name}</b>
          <p>{overlay.waiting ? t("desk.waiting") : t("desk.connecting")}</p>
          {overlay.slow && <p className="desk-sheet-hint">{t("desk.firstTime", { name })}</p>}
          <div className="desk-sheet-actions">
            <button type="button" className="btn2" onClick={onCancel}>
              {t("desk.cancel")}
            </button>
          </div>
        </div>
      </div>
    );
  if (overlay.kind === "closed") {
    const why = reasonKey(overlay.reason);
    return (
      <div className="desk-card-wrap">
        <div className="desk-sheet" role="alertdialog" aria-labelledby="desk-closed-title" aria-describedby="desk-closed-why">
          <span className="desk-sheet-icon" aria-hidden="true">
            <Icon name="power" size={22} />
          </span>
          <b className="desk-sheet-name" id="desk-closed-title">
            {t("desk.closedTitle", { name })}
          </b>
          <p id="desk-closed-why">{t(why.key)}</p>
          {why.detail && <p className="desk-sheet-detail">{why.detail}</p>}
          <div className="desk-sheet-actions">
            <button type="button" className="btn2" onClick={onBack}>
              {t("desk.back")}
            </button>
            <button type="button" className="btn2 primary" onClick={onReconnect}>
              {t("desk.reconnect")}
            </button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="desk-card-wrap">
      <form
        className="desk-sheet"
        aria-labelledby="desk-pass-title"
        onSubmit={(e) => {
          e.preventDefault();
          if (pass) onPass(pass);
        }}
      >
        <span className="desk-sheet-icon" aria-hidden="true">
          <Icon name="lock" size={22} />
        </span>
        <b className="desk-sheet-name" id="desk-pass-title">
          {name}
        </b>
        <p>{t("desk.passphraseHint", { name })}</p>
        {overlay.error && <p className="desk-sheet-err">{reasonKey(overlay.error).detail ?? t(reasonKey(overlay.error).key)}</p>}
        <input className="field desk-pass" type="password" autoComplete="off" autoFocus value={pass} placeholder={t("desk.passphrase")} aria-label={t("desk.passphrase")} onChange={(e) => setPass(e.target.value)} />
        <div className="desk-sheet-actions">
          <button type="button" className="btn2" onClick={onBack}>
            {t("desk.cancel")}
          </button>
          <button type="submit" className="btn2 primary" disabled={!pass}>
            {t("desk.connect")}
          </button>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- toolbar

type ToolbarProps = {
  name: string;
  info: PlayerInfo | null;
  prefs: Prefs;
  onPrefs: (p: Prefs) => void;
  qualities?: Quality[];
  /** The kinds of source the host offers; empty: no Source group. */
  sourceKinds: SourceKind[];
  /** The Mac's program that needs Screen Recording, for the windows' empty state. */
  program: string;
  offerMeta: boolean;
  menu: MenuName | null;
  setMenu: (m: MenuName | null) => void;
  away: boolean;
  fullscreen: boolean;
  reconnecting: boolean;
  /** The host can lock its screen (`offersLock`); without it the lock button is not shown. */
  canLock?: boolean;
  initialCollapsed?: boolean;
  initialSub?: SubMenu;
  onQuality: (q: Quality) => void;
  onMode: (m: "video" | "pictures") => void;
  onSources: () => void;
  onSource: (ref: SourceRef) => void;
  onCombo: (codes: string[]) => void;
  onPaste: () => void;
  onLock: () => void;
  onFullscreen: () => void;
  onDisconnect: () => void;
};

function BarButton({ icon, label, onClick, pressed, disabled, menu, btnRef, expanded }: { icon: IconName; label: string; onClick: () => void; pressed?: boolean; disabled?: boolean; menu?: boolean; expanded?: boolean; btnRef?: RefObject<HTMLButtonElement | null> }) {
  return (
    <button
      ref={btnRef}
      type="button"
      className={`desk-tb${pressed ? " on" : ""}${menu ? " menu" : ""}`}
      aria-label={label}
      title={label}
      aria-pressed={pressed === undefined ? undefined : pressed}
      aria-haspopup={menu ? "menu" : undefined}
      aria-expanded={menu ? !!expanded : undefined}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} size={18} />
      {menu && (
        <span className="desk-tb-caret" aria-hidden="true">
          <Icon name="down" size={10} />
        </span>
      )}
    </button>
  );
}

/** The floating pill at the top of the picture, as RustDesk's: who and how fast, then the menus and actions, then Disconnect. */
export function DesktopToolbar(p: ToolbarProps) {
  const { t } = useLang();
  const [collapsed, setCollapsed] = useState(!!p.initialCollapsed);
  const displayBtn = useRef<HTMLButtonElement>(null);
  const keysBtn = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [sub, setSub] = useState<SubMenu | null>(p.initialSub ?? null);
  const info = p.info;
  // The host says whether it takes input in `ready` (which also sets the mode), not when the socket opens:
  // between the two (a reconnect, a screen being unlocked) nothing is known yet, so nothing is claimed.
  const open = info?.state === "open" && !!info.mode;
  const hostViewOnly = open && !info.input;
  const viewOnly = p.prefs.viewOnly || hostViewOnly;
  const inputAllowed = open && !viewOnly;
  const anchor = p.menu === "display" ? displayBtn : keysBtn;

  // Opening the Display menu asks the host for its sources (the menu shows the last list meanwhile);
  // a menu that closes leaves the windows' list.
  useEffect(() => {
    if (p.menu === "display" && p.sourceKinds.length) p.onSources();
    if (p.menu !== "display") setSub(null);
  }, [p.menu]);
  // The windows' list and the way back take the focus as the main view did.
  useEffect(() => {
    if (p.menu) menuRef.current?.querySelector<HTMLElement>("[role^=menuitem]:not(:disabled)")?.focus({ preventScroll: true });
  }, [sub]);

  // The menu hangs under its button, kept inside the window; it lives outside the pill, which may scroll sideways.
  useLayoutEffect(() => {
    if (!p.menu) return setPos(null);
    const place = () => {
      const b = anchor.current?.getBoundingClientRect();
      // The session root, read through the button: its ref is attached after this effect runs.
      const s = anchor.current?.closest(".desk-session")?.getBoundingClientRect();
      const w = menuRef.current?.offsetWidth ?? 260;
      if (!b || !s) return;
      const left = Math.max(8, Math.min(b.left + b.width / 2 - s.left - w / 2, s.width - w - 8));
      setPos({ left, top: b.bottom - s.top + 8 });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [p.menu, sub]);

  const toggle = (m: MenuName) => p.setMenu(p.menu === m ? null : m);
  const pick = (fn: () => void, close = true) => () => {
    fn();
    if (close) p.setMenu(null);
  };
  const modes = info?.modes ?? [];
  // The host's list, and the session's own quality where the host did not list it (a remembered `full`
  // on a host that learns its screen's size from its first session).
  const qualities = p.qualities?.length ? QUALITIES.filter((q) => p.qualities!.includes(q) || q === info?.quality) : [];
  const list = info?.sources;
  const windows = list?.windows ? sortWindows(list.windows) : undefined;
  const curWindow = info?.source?.window !== undefined ? list?.windows?.find((w) => w.id === info.source!.window) : undefined;
  const pickSource = (ref: SourceRef) => pick(() => !sameSource(info?.source, ref) && p.onSource(ref));
  const tone = p.reconnecting ? "warn" : open ? "ok" : "idle";

  if (collapsed)
    return (
      <div className={`desk-bar${p.away ? " away" : ""}`}>
        <button type="button" className="desk-handle" aria-label={t("desk.expand")} title={t("desk.expand")} onClick={() => setCollapsed(false)}>
          <Icon name="down" size={14} />
        </button>
      </div>
    );
  return (
    <>
      <div className={`desk-bar${p.away ? " away" : ""}`}>
        <div className="desk-pill" role="toolbar" aria-label={p.name}>
          <span className="desk-pill-id">
            <i className={`desk-dot tone-${tone}`} aria-hidden="true" />
            <b title={p.name}>{p.name}</b>
            {typeof info?.delayMs === "number" && <span className="desk-delay">{t("desk.delay", { ms: info.delayMs })}</span>}
          </span>
          <span className="desk-sep" aria-hidden="true" />
          <BarButton icon="display" label={t("desk.display")} menu expanded={p.menu === "display"} btnRef={displayBtn} onClick={() => toggle("display")} />
          <BarButton icon="keyboard" label={t("desk.keyboard")} menu expanded={p.menu === "keyboard"} btnRef={keysBtn} disabled={!inputAllowed} onClick={() => toggle("keyboard")} />
          <BarButton icon="eye" label={hostViewOnly ? t("desk.viewOnlyHost") : t("desk.viewOnly")} pressed={viewOnly} disabled={hostViewOnly || !open} onClick={() => p.onPrefs({ ...p.prefs, viewOnly: !p.prefs.viewOnly })} />
          {inputAllowed && p.canLock && <BarButton icon="lock" label={t("desk.lockAndEnd")} onClick={p.onLock} />}
          <BarButton icon={p.fullscreen ? "shrink" : "expand"} label={p.fullscreen ? t("desk.exitFullscreen") : t("desk.fullscreen")} onClick={p.onFullscreen} />
          <BarButton
            icon="up"
            label={t("desk.collapse")}
            onClick={() => {
              p.setMenu(null);
              setCollapsed(true);
            }}
          />
          <span className="desk-sep" aria-hidden="true" />
          <button type="button" className="desk-end" aria-label={t("desk.disconnect")} title={t("desk.disconnect")} onClick={p.onDisconnect}>
            <Icon name="power" size={16} />
            <span>{t("desk.disconnect")}</span>
          </button>
        </div>
      </div>
      {p.menu && (
        <MenuPanel key={p.menu} label={p.menu === "display" ? t("desk.display") : t("desk.keyboard")} anchor={anchor} onClose={() => p.setMenu(null)} panelRef={menuRef} className="desk-bar-menu" style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: 0 }}>
          {p.menu === "display" && sub === "windows" ? (
            <div className="desk-src">
              <MenuItem kind="action" label={t("desk.src.back")} onSelect={() => setSub(null)} />
              <div className="desk-msep" role="separator" />
              <MenuGroup label={t("desk.src.windowsTitle")}>
                {!windows ? (
                  <p className="desk-src-note" role="status">
                    <span className="desk-spin sm" aria-hidden="true" />
                    {t("desk.src.loading")}
                  </p>
                ) : windows.length ? (
                  <div className="desk-src-list">
                    {windows.map((w) => (
                      <MenuItem key={w.id} kind="radio" checked={sameSource(info?.source, { window: w.id })} label={w.app || t("desk.src.untitled")} hint={w.title || t("desk.src.untitled")} title={w.title ? `${w.app} — ${w.title}` : w.app} onSelect={pickSource({ window: w.id })} />
                    ))}
                  </div>
                ) : (
                  <p className="desk-src-note">{list?.windowsNeed === "screen" ? t("desk.src.needScreen", { program: p.program }) : list?.windowsError ? t("desk.src.listFailed", { why: list.windowsError }) : t("desk.src.noWindows")}</p>
                )}
              </MenuGroup>
            </div>
          ) : p.menu === "display" ? (
            <>
              {p.sourceKinds.length > 0 && (
                <div className="desk-src">
                  <MenuGroup label={t("desk.source")}>
                    {list ? (
                      list.displays.map((d) => (
                        <MenuItem
                          key={d.id}
                          kind="radio"
                          checked={sameSource(info?.source, { display: d.id })}
                          label={d.name}
                          title={d.name}
                          hint={[displayHint(d), d.main ? t("desk.src.main") : ""].filter(Boolean).join(" · ")}
                          onSelect={pickSource({ display: d.id })}
                        />
                      ))
                    ) : (
                      <p className="desk-src-note" role="status">
                        <span className="desk-spin sm" aria-hidden="true" />
                        {t("desk.src.loading")}
                      </p>
                    )}
                    {p.sourceKinds.includes("windows") && (
                      <MenuItem
                        kind="radio"
                        checked={info?.source?.window !== undefined}
                        label={t("desk.src.windows")}
                        hint={curWindow ? [curWindow.app, curWindow.title].filter(Boolean).join(" — ") : t("desk.src.windowsHint")}
                        onSelect={() => {
                          // Each time it opens: the list as it is now.
                          p.onSources();
                          setSub("windows");
                        }}
                      />
                    )}
                  </MenuGroup>
                </div>
              )}
              <MenuGroup label={t("desk.scale")}>
                {SCALES.map((s) => (
                  <MenuItem key={s} kind="radio" checked={p.prefs.scale === s} label={t(SCALE_KEY[s])} onSelect={pick(() => p.onPrefs({ ...p.prefs, scale: s }))} />
                ))}
              </MenuGroup>
              {qualities.length > 0 && (
                <MenuGroup label={t("desk.quality")}>
                  {qualities.map((q) => (
                    <MenuItem key={q} kind="radio" checked={(info?.quality ?? p.prefs.quality) === q} label={t(QUALITY_KEY[q][0])} hint={t(QUALITY_KEY[q][1])} onSelect={pick(() => p.onQuality(q))} />
                  ))}
                </MenuGroup>
              )}
              {modes.length > 1 && (
                <MenuGroup label={t("desk.stream")}>
                  {(["video", "pictures"] as const).map((m) => (
                    <MenuItem key={m} kind="radio" checked={info?.mode === m} label={m === "video" ? t("desk.video") : t("desk.pictures")} hint={m === "video" ? t("desk.streamHint.video") : t("desk.streamHint.pictures")} onSelect={pick(() => p.onMode(m))} />
                  ))}
                </MenuGroup>
              )}
              <div className="desk-msep" role="separator" />
              <MenuItem kind="check" checked={p.prefs.stats} label={t("desk.showInfo")} onSelect={() => p.onPrefs({ ...p.prefs, stats: !p.prefs.stats })} />
            </>
          ) : (
            <>
              <MenuGroup label={t("desk.sendKeys")}>
                {SPECIAL_KEYS.map((k) => (
                  <MenuItem key={k.id} kind="action" label={t(k.label)} onSelect={pick(() => p.onCombo(k.codes))} />
                ))}
              </MenuGroup>
              <div className="desk-msep" role="separator" />
              {p.offerMeta && <MenuItem kind="check" checked={p.prefs.metaAsCtrl} label={t("desk.metaAsCtrl")} hint={t("desk.metaAsCtrlHint")} onSelect={() => p.onPrefs({ ...p.prefs, metaAsCtrl: !p.prefs.metaAsCtrl })} />}
              <MenuItem kind="action" label={t("desk.paste")} hint={t("desk.pasteHint")} onSelect={pick(p.onPaste)} />
            </>
          )}
        </MenuPanel>
      )}
    </>
  );
}
