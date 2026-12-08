import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { DelegationView } from "../space/agents/delegation-view.ts";
import { Glyph } from "./ChatToolRow.tsx";
import { FullMark } from "./ChatWork.tsx";
import { useLang } from "./i18n.ts";
import { type Glyphish, type LeadView, type Member, delegateLabel, monogram, nameIn } from "./orders-rules.ts";

/**
 * The Orders window's small shared pieces (docs/orders.md#the-command-desk-page-as-built): the one
 * status glyph set, a member's monogram, the lead's chip, the second-click button that replaces a
 * native confirm(), and the quiet pill with a menu that opens upward (the composer's To, Mode,
 * Model, Effort and Permission, the schedule form's pickers).
 */

/** The current team, for drawing members' names in the page's language (`delegateLabel`). */
export const TeamContext = createContext<Member[]>([]);

/** A delegate's name as the page draws it: the team member's localized title, else the stored one. */
export function useDelegateName(): (d: Pick<DelegationView, "to">) => string {
  const { lang } = useLang();
  const members = useContext(TeamContext);
  return (d) => delegateLabel(lang, members, d);
}

const GLYPH_KEY = { working: "orders.working", needs: "orders.needsYou", done: "orders.done", failed: "orders.failed", idle: "orders.idle" } as const;

/** A state as one glyph: a spinner (working), the amber question badge (needs you), a check (done), a red dot (failed), a grey dot (idle). */
export function StatusGlyph({ kind, label }: { kind: Glyphish; label?: string }) {
  const { t } = useLang();
  return (
    <span className={`orders-glyph ${kind}`} role="img" aria-label={label ?? t(GLYPH_KEY[kind])} title={label ?? t(GLYPH_KEY[kind])}>
      {kind === "needs" ? "?" : kind === "done" ? <Glyph name="check" size={10} weight={2} /> : null}
    </span>
  );
}

/** A member's monogram in a neutral round chip (no emoji, no colour: colour is for state). */
export const Avatar = ({ name, size = "md" }: { name: string; size?: "sm" | "md" | "lg" }) => (
  <span className={`orders-ava ${size}`} aria-hidden="true">
    {monogram(name)}
  </span>
);

/** Who leads a topic: monogram and name; Full marked. */
export function LeadChip({ lead, showFull = true }: { lead: LeadView; showFull?: boolean }) {
  const { lang, t } = useLang();
  const name = nameIn(lang, lead) || lead.agent;
  return (
    <span className="orders-lead" title={lead.role ? `${name} · ${lead.agent}` : t("orders.lead.removed", { agent: lead.agent })}>
      <Avatar name={name} size="sm" />
      <span className="orders-lead-name">{name}</span>
      {showFull && lead.permission === "full" && <FullMark />}
    </span>
  );
}

/**
 * A button that acts on its second click: the first turns it into the question ("Delete?") for 3 s.
 * Replaces the native confirm() on this page; nothing is undone, so the second click is the guard.
 */
export function ConfirmButton({ label, ask, onConfirm, className = "inbox-pill", disabled, icon }: { label: string; ask: string; onConfirm: () => void; className?: string; disabled?: boolean; icon?: ReactNode }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <button
      type="button"
      className={`${className} orders-confirm${armed ? " armed" : ""}`}
      disabled={disabled}
      aria-live="polite"
      onClick={(e) => {
        e.stopPropagation();
        if (armed) {
          setArmed(false);
          onConfirm();
        } else setArmed(true);
      }}
    >
      {icon}
      {armed ? ask : label}
    </button>
  );
}

/** One line of a pill's menu. */
export type MenuItem = { key: string; label: string; hint?: string; disabled?: boolean; selected?: boolean; group?: string; lead?: ReactNode };

/**
 * A quiet pill (icon, its value, a chevron) whose menu opens upward. Arrow keys move, Enter or Space
 * picks, 1–9 picks that line, Escape and Tab close (Escape is kept from the window, which would
 * close too), a press outside closes. `open` may be held by the caller (the composer opens a pill
 * from a `/` command); `fixed` draws the pill as a plain fact with no menu.
 */
export function PillMenu({ name, icon, value, items, onPick, foot = [], open: held, onOpen, disabled, title, fixed, className = "", initialOpen = false }: {
  name: string;
  icon?: ReactNode;
  value: string;
  items: MenuItem[];
  onPick: (key: string) => void;
  foot?: string[];
  open?: boolean;
  onOpen?: (open: boolean) => void;
  disabled?: boolean;
  title?: string;
  fixed?: boolean;
  className?: string;
  /** Drawn open (a static render: tests). */
  initialOpen?: boolean;
}) {
  const [own, setOwn] = useState(initialOpen);
  const open = held ?? own;
  const setOpen = (v: boolean) => {
    setOwn(v);
    onOpen?.(v);
  };
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const options = () => [...(wrap.current?.querySelectorAll<HTMLButtonElement>("[role=option]:not(:disabled)") ?? [])];
  useEffect(() => {
    if (!open) return;
    (options().find((el) => el.getAttribute("aria-selected") === "true") ?? options()[0])?.focus();
    const away = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  };
  const choose = (key: string) => {
    close(true);
    onPick(key);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === "Tab" && open) close(false);
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && open) {
      e.preventDefault();
      const list = options();
      const at = list.indexOf(document.activeElement as HTMLButtonElement);
      list[(at + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length]?.focus();
    } else if (open && /^[1-9]$/.test(e.key)) {
      const el = options()[Number(e.key) - 1];
      if (el) {
        e.preventDefault();
        el.click();
      }
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !open && e.target === button.current) {
      e.preventDefault();
      setOpen(true);
    }
  };
  if (fixed)
    return (
      <span className={`orders-pill fixed ${className}`} title={title ?? `${name}: ${value}`}>
        {icon}
        <span className="orders-pill-text">{value}</span>
      </span>
    );
  const groups = [...new Set(items.map((i) => i.group ?? ""))];
  let n = 0;
  return (
    <div className={`orders-pillwrap ${className}`} ref={wrap} onKeyDown={onKey}>
      <button ref={button} type="button" className="orders-pill" aria-haspopup="listbox" aria-expanded={open} aria-label={`${name}: ${value}`} title={title ?? `${name}: ${value}`} disabled={disabled} onClick={() => setOpen(!open)}>
        {icon}
        <span className="orders-pill-text">{value}</span>
        <Glyph name="chevron" size={11} weight={1.4} className="orders-pill-chev" />
      </button>
      {open && (
        <div className="orders-menu" role="listbox" aria-label={name}>
          {groups.map((g) => (
            <div key={g || "-"} className={g ? "orders-menu-group" : undefined} role="group" aria-label={g || name}>
              {g && <p className="orders-menu-head">{g}</p>}
              {items.filter((i) => (i.group ?? "") === g).map((i) => {
                const num = i.disabled ? null : ++n;
                return (
                  <button key={i.key} type="button" role="option" aria-selected={!!i.selected} disabled={i.disabled} className={`orders-menu-opt${i.selected ? " on" : ""}`} onClick={() => choose(i.key)}>
                    {i.lead}
                    <span className="orders-menu-label">{i.label}</span>
                    {i.hint && <small>{i.hint}</small>}
                    {num !== null && num <= 9 && <kbd aria-hidden="true">{num}</kbd>}
                  </button>
                );
              })}
            </div>
          ))}
          {foot.map((f) => (
            <p key={f} className="orders-menu-foot">
              {f}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
