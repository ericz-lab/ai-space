/**
 * What an agent or an app put in a fixed place of the shell (docs/interface.md): a widget or a
 * component as a dashboard draws it, with nothing around it. Its box has the height it was given, so
 * nothing moves while it loads; its menu comes with the pointer, the focus or a long press.
 */
import type { Part, Place } from "../../space/interface/types.ts";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { Notice } from "../States.tsx";
import { type Thing, WidgetCard, useThings } from "./BoardCard.tsx";
import { useWidgets } from "./board-data.ts";
import ComponentFrame from "./ComponentFrame.tsx";
import { useShell } from "./context.ts";
import Guard from "./Guard.tsx";
import { changeInterface, useInterface } from "./interface-data.ts";
import { movePart, partRef, partsAt } from "./interface-rules.ts";
import { type MenuItem, useHold, useMenu } from "./RailMenu.tsx";

/** A part this tall shows what a widget of two rows does. */
const TALL = 260;

export const removePart = (id: string) => changeInterface((now) => (now.parts.some((p) => p.id === id) ? { parts: now.parts.filter((p) => p.id !== id) } : null));
export const stepPart = (id: string, by: 1 | -1) =>
  changeInterface((now) => {
    const parts = movePart(now.parts, id, by);
    return parts === now.parts ? null : { parts };
  });

export default function Parts({ place }: { place: Place }) {
  const parts = partsAt(useInterface().now.parts, place);
  return parts.length ? <PartList place={place} parts={parts} /> : null;
}

export function PartList({ place, parts }: { place: Place; parts: Part[] }) {
  const { things, ready } = useThings();
  return (
    <div className={`if-parts ${place}`}>
      {parts.map((p, i) => (
        <PartBox key={p.id} part={p} thing={things.get(p.ref)} ready={ready} first={i === 0} last={i === parts.length - 1} />
      ))}
    </div>
  );
}

function PartBox({ part: p, thing, ready, first, last }: { part: Part; thing: Thing | undefined; ready: boolean; first: boolean; last: boolean }) {
  const { t } = useLang();
  const { apps, go, openTab } = useShell();
  const { menu, openMenu } = useMenu();
  const beside = p.place === "talk";
  const widgets = useWidgets();
  const ref = partRef(p.ref);
  const name = thing?.title ?? ref?.id ?? p.ref;
  const w = ref?.kind === "widget" ? widgets.data?.find((x) => x.id === ref.id) : undefined;
  const app = w && apps.find((a) => a.id === (w.peer ? `${w.peer}/${w.app}` : w.app));
  const items: MenuItem[] = [
    ...(app ? [{ key: "open", label: t("board.open"), run: () => (beside ? openTab({ kind: "app", id: app.id }) : go({ at: "app", id: app.id })) }] : []),
    ...(first ? [] : [{ key: "up", label: t("shell.moveUp"), run: () => stepPart(p.id, -1) }]),
    ...(last ? [] : [{ key: "down", label: t("shell.moveDown"), run: () => stepPart(p.id, 1) }]),
    { key: "remove", label: t("iface.part.remove"), run: () => removePart(p.id) },
  ];
  const onMenu = (at: Parameters<typeof openMenu>[0], under?: boolean) => openMenu(at, name, items, under);
  const hold = useHold(onMenu);
  const away = <Notice action={{ label: t("iface.part.remove"), onClick: () => removePart(p.id) }}>{`${name}: ${t("iface.part.away")}`}</Notice>;
  if (!ref || (ready && !thing)) return <div className="if-away">{away}</div>;
  return (
    <section className="if-part" aria-label={name} style={{ height: p.h }} {...hold}>
      <Guard instead={away}>{thing && (ref.kind === "widget" ? <WidgetCard id={ref.id} beside={beside} size={`${p.place === "start" || p.place === "talk" ? 2 : 1}x${p.h >= TALL ? 2 : 1}`} /> : <ComponentFrame id={ref.id} />)}</Guard>
      <button type="button" className="if-menu" aria-label={t("iface.part.menu", { name })} aria-haspopup="menu" onClick={(e) => onMenu(e, true)}>
        <Glyph name="more" size={16} weight={1.6} />
      </button>
      {menu}
    </section>
  );
}
