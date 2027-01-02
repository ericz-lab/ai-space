import { useEffect, useRef, useState } from "react";
import { type DashboardView, boardTitle, defaultSize } from "../../space/dashboards/types.ts";
import { sendJson } from "../api.ts";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { Loading, Notice } from "../States.tsx";
import BoardCard, { CardHead, ToPhone, WidgetCard, useThings } from "./BoardCard.tsx";
import { newItemId, saveBoard, useWidgets, useWidgetsFor } from "./board-data.ts";
import { useClientWidgets } from "./client-widgets.ts";
import { TallComponent } from "./ComponentFrame.tsx";
import { useShell } from "./context.ts";

/** One live card in a conversation, from a `[[show …]]` line (docs/dashboards.md#a-card-in-a-conversation). */
export default function ShowCard({ kind, id: named, machine }: {
  kind: "widget" | "component" | "dashboard" | "app";
  id: string;
  /** The machine the conversation runs on, whose thing it is; null: this one. */
  machine: string | null;
}) {
  const { t } = useLang();
  const shell = useShell();
  const { things, ready } = useThings();
  const id = machine ? `${machine}/${named}` : named;
  const ref = `${kind}:${id}`;
  const thing = things.get(ref);
  // A widget made a moment ago is not in the list read before.
  const looked = useWidgetsFor(kind === "widget" ? [ref] : []);
  const items = useWidgets().data?.find((w) => w.id === id)?.kind === "items";
  const toPhone = useClientWidgets() && kind === "widget" && items;
  // Another machine lends its apps and widgets; its components and dashboards stay there.
  const elsewhere = machine !== null && (kind === "component" || kind === "dashboard");
  // A dashboard or app made a moment ago may not be in the shell's lists yet.
  const missing = !thing && !elsewhere && (kind === "dashboard" || kind === "app");
  useEffect(() => {
    if (missing) shell.reload();
    // Once: a thing that is really gone must not be asked for again and again.
  }, [missing]);

  if (elsewhere) return <Notice>{t("board.elsewhere", { machine })}</Notice>;
  if (!thing) return ready && looked ? <BoardCard item={{ ref, w: 1, h: 1 }} thing={undefined} ready /> : <Loading small />;
  const app = kind === "widget" ? shell.apps.find((a) => a.widgets.some((w) => w.id === id))?.id : id;
  const open = () => {
    if (kind === "dashboard") shell.go({ at: "dashboard", id });
    else if (kind === "component") shell.openTab({ kind: "component", id });
    else if (app) shell.openTab({ kind: "app", id: app });
  };
  const board = kind === "dashboard" ? shell.dashboards.find((d) => d.id === id) : undefined;
  return (
    <section className="bd-show" data-kind={kind} aria-label={thing.title}>
      {kind === "widget" ? <WidgetCard id={id} beside /> : <CardHead thing={thing} onOpen={open} />}
      {kind === "component" && <TallComponent id={id} />}
      {board && <p className="bd-quiet bd-show-line">{board.items.map((i) => things.get(i.ref)?.title).filter(Boolean).slice(0, 6).join(" · ") || t("board.empty")}</p>}
      {toPhone && <ToPhone id={id} words />}
      <div className="bd-show-acts">
        <Pin thing={thing} />
        {(kind !== "widget" || app) && (
          <button type="button" className="icon-btn" aria-label={t("board.open")} title={t("board.open")} onClick={open}>
            <Glyph name="popout" size={15} weight={1.5} />
          </button>
        )}
      </div>
    </section>
  );
}

const PinIcon = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5.6 2.2h4.8M6.2 2.2v4L4.2 9h7.6l-2-2.8v-4M8 9v4.8" />
  </svg>
);

/** A dashboard goes to the rail; anything else asks which dashboards it is on. */
function Pin({ thing }: { thing: { ref: string; kind: Parameters<typeof defaultSize>[0]; title: string; widgetSize?: string } }) {
  const { t, lang } = useLang();
  const { dashboards, rail, setRail, reload } = useShell();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const has = (d: DashboardView) => d.items.some((i) => i.ref === thing.ref);
  const pinned = thing.kind === "dashboard" ? rail.includes(thing.ref) : dashboards.some(has);

  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLElement>("[role^=menuitem]")?.focus();
    const away = (e: Event) => e.target instanceof Node && !box.current?.contains(e.target) && setOpen(false);
    addEventListener("pointerdown", away);
    return () => removeEventListener("pointerdown", away);
  }, [open]);

  const attempt = async (fn: () => Promise<void>) => {
    setError(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const card = () => ({ id: newItemId(), ref: thing.ref, ...defaultSize(thing.kind, thing.widgetSize) });
  const toggle = (d: DashboardView) =>
    attempt(async () => {
      const off = has(d);
      let base = d;
      for (let tries = 0; tries < 4; tries++) {
        const r = await saveBoard(base, { title: base.title, items: off ? base.items.filter((i) => i.ref !== thing.ref) : [...base.items, card()] });
        if ("saved" in r) return;
        if (!("newer" in r)) throw new Error("refused" in r ? r.refused : r.failed);
        base = r.newer;
      }
    });
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  return (
    <div className="bd-pin" ref={box}>
      <button
        ref={button}
        type="button"
        className={`icon-btn${pinned ? " on" : ""}`}
        aria-label={t(pinned && thing.kind === "dashboard" ? "board.unpin" : "board.pin")}
        title={t(pinned && thing.kind === "dashboard" ? "board.unpin" : "board.pin")}
        {...(thing.kind === "dashboard" ? { "aria-pressed": pinned } : { "aria-haspopup": "menu", "aria-expanded": open })}
        onClick={() => (thing.kind === "dashboard" ? void attempt(() => setRail(pinned ? rail.filter((r) => r !== thing.ref) : [...rail, thing.ref])) : setOpen(!open))}
      >
        <PinIcon />
      </button>
      {open && (
        <div
          className="bd-menu"
          role="menu"
          aria-label={t("board.pinTo")}
          onKeyDown={(e) => {
            const all = [...e.currentTarget.querySelectorAll<HTMLElement>("[role^=menuitem]")];
            const at = all.indexOf(document.activeElement as HTMLElement);
            const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[e.key];
            if (to !== undefined) {
              e.preventDefault();
              all.at(to % all.length)?.focus();
            } else if (e.key === "Escape") {
              e.stopPropagation();
              close();
            } else if (e.key === "Tab") setOpen(false);
          }}
        >
          {dashboards.map((d) => (
            <button key={d.id} type="button" role="menuitemcheckbox" aria-checked={has(d)} tabIndex={-1} onClick={() => (void toggle(d), close())}>
              <span className="menu-check">{has(d) && <Glyph name="check" size={14} weight={1.8} />}</span>
              <span>{boardTitle(d, lang === "zh")}</span>
            </button>
          ))}
          <button type="button" role="menuitem" tabIndex={-1} className="bd-menu-new" onClick={() => (void attempt(() => sendJson("POST", "/api/dashboards", { title: thing.title.slice(0, 60), items: [card()] })), close())}>
            <span className="menu-check">
              <Glyph name="plus" size={14} weight={1.5} />
            </span>
            <span>{t("board.new")}</span>
          </button>
        </div>
      )}
      {error && (
        <div className="bd-pin-error">
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
    </div>
  );
}
