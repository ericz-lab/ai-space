/**
 * Settings, Appearance: the interface of the whole Space (docs/interface.md). What is changed often
 * stands open; what the rail shows, the parts and the earlier changes are behind one disclosure.
 */
import { type ReactNode, useState } from "react";
import { DENSITIES, type LayoutOf, type Look, PARTS_A_PLACE, PLACES, type Place, TEXT_SIZES } from "../../space/interface/types.ts";
import { relTime } from "../format.ts";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { IconButton } from "../Window.tsx";
import BoardAdd from "./BoardAdd.tsx";
import { useThings } from "./BoardCard.tsx";
import { useShell } from "./context.ts";
import { changeInterface, restoreInterface, undoInterface, useInterface } from "./interface-data.ts";
import { CORNERS, HEIGHTS, nearest, openRoute, partRef, partsAt } from "./interface-rules.ts";
import { changeText, useAgentName } from "./InterfaceNotice.tsx";
import { removePart, stepPart } from "./Parts.tsx";
import { routeHash } from "./route.ts";

const look = (change: Partial<Look>) => changeInterface(() => ({ look: change }));
const layout = (change: Partial<LayoutOf>) => changeInterface(() => ({ layout: change }));
/** The colours go with it: they would lie over the theme that was just chosen. */
export const setSpaceTheme = (theme: string | null) => look({ theme, light: null, dark: null });

const RECENT = [5, 10, 20, 50];

function Choice<T extends string>({ label, value, options, onPick }: { label: string; value: T; options: { value: T; label: string }[]; onPick: (v: T) => void }) {
  return (
    <label className="setrow">
      {label}
      <select className="setselect" value={value} onChange={(e) => {
        const to = options.find((o) => o.value === e.target.value);
        if (to) onPick(to.value);
      }}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export default function InterfaceSettings({ unread }: { unread: number }) {
  const { t, lang } = useLang();
  const { apps, dashboards } = useShell();
  const { things } = useThings();
  const { doc, view } = useInterface();
  const who = useAgentName();
  const [more, setMore] = useState(false);
  const [adding, setAdding] = useState<Place | null>(null);
  const { look: l, layout: at, parts } = doc;
  const [newest, ...earlier] = view?.changes ?? [];
  const hidden = (part: LayoutOf["hide"][number]) => at.hide.includes(part);
  const showPart = (part: LayoutOf["hide"][number], on: boolean) => changeInterface((now) => ({ layout: { hide: on ? now.layout.hide.filter((h) => h !== part) : [...now.layout.hide, part] } }));

  const corner = l.radius === null ? "theme" : String(nearest(CORNERS, l.radius));
  const opens = [
    { value: "start", label: t("iface.opens.start") },
    { value: "builtin:all", label: t("shell.all") },
    { value: "builtin:inbox", label: t("inbox.title") },
    ...dashboards.map((d) => `dashboard:${d.id}`).concat(apps.map((a) => `app:${a.id}`)).flatMap((ref) => {
      const thing = things.get(ref);
      return thing ? [{ value: ref, label: thing.title }] : [];
    }),
  ];
  // One that is not in the list was asked for in a conversation, or its app is away.
  if (!opens.some((o) => o.value === at.open)) opens.push({ value: at.open, label: openRoute(at.open) && !/^(app|dashboard):/.test(at.open) ? at.open.replace(/^\w+:/, "") : t("iface.opens.gone", { name: at.open.replace(/^\w+:/, "") }) });

  const page = (part: "all" | "inbox", name: string, count = 0) => (
    <div className="setrow if-shows">
      <span id={`if-shows-${part}`}>{t("iface.shows", { name })}</span>
      <span className="if-acts">
        <a className="linkbtn" href={routeHash({ at: part })}>
          {t("iface.goto", { name })}
          {count > 0 && ` (${count})`}
        </a>
        <input type="checkbox" role="switch" aria-labelledby={`if-shows-${part}`} checked={!hidden(part)} onChange={() => showPart(part, hidden(part))} />
      </span>
    </div>
  );

  let body: ReactNode = null;
  if (more)
    body = (
      <>
        <Choice
          label={t("iface.recent")}
          value={hidden("recent") ? "0" : String(at.recent)}
          options={[{ value: "0", label: t("iface.recent.off") }, ...[...new Set([...RECENT, at.recent])].toSorted((a, b) => a - b).map((n) => ({ value: String(n), label: String(n) }))]}
          onPick={(n) => (n === "0" ? showPart("recent", false) : changeInterface((now) => ({ layout: { recent: Number(n), hide: now.layout.hide.filter((h) => h !== "recent") } })))}
        />
        {page("all", t("shell.all"))}
        {page("inbox", t("inbox.title"), unread)}
        {PLACES.map((place) => {
          const here = partsAt(parts, place), full = here.length >= PARTS_A_PLACE;
          return (
            <div key={place} role="group" className="if-place" aria-label={`${t("iface.parts")}: ${t(`iface.place.${place}`)}`}>
              <div className="setrow">
                {t(`iface.place.${place}`)}
                <button type="button" className="btn2 sm" disabled={full} aria-label={t("iface.add", { place: t(`iface.place.${place}`) })} onClick={() => setAdding(place)}>
                  {t(full ? "iface.parts.full" : "iface.parts.add")}
                </button>
              </div>
              {here.map((p, i) => {
                const name = things.get(p.ref)?.title ?? partRef(p.ref)?.id ?? p.ref;
                return (
                  <div key={p.id} className="setrow if-partrow">
                    <span className="if-name">{name}</span>
                    <span className="if-acts">
                      <select className="setselect" aria-label={t("iface.parts.height", { name })} value={nearest(HEIGHTS.map((h) => h.px), p.h)} onChange={(e) => {
                        const h = Number(e.target.value);
                        changeInterface((now) => ({ parts: now.parts.map((x) => (x.id === p.id ? { ...x, h } : x)) }));
                      }}>
                        {HEIGHTS.map((h) => (
                          <option key={h.name} value={h.px}>
                            {t(`iface.height.${h.name}`)}
                          </option>
                        ))}
                      </select>
                      {here.length > 1 && (
                        <>
                          <button type="button" className="icon-btn if-up" aria-label={`${t("shell.moveUp")}: ${name}`} title={t("shell.moveUp")} disabled={i === 0} onClick={() => stepPart(p.id, -1)}>
                            <Glyph name="chevron" size={14} weight={1.6} />
                          </button>
                          <button type="button" className="icon-btn if-down" aria-label={`${t("shell.moveDown")}: ${name}`} title={t("shell.moveDown")} disabled={i === here.length - 1} onClick={() => stepPart(p.id, 1)}>
                            <Glyph name="chevron" size={14} weight={1.6} />
                          </button>
                        </>
                      )}
                      <IconButton icon="close" label={`${t("iface.part.remove")}: ${name}`} onClick={() => removePart(p.id)} />
                    </span>
                  </div>
                );
              })}
            </div>
          );
        })}
        {earlier.length > 0 && (
          <div className="if-earlier">
            <h3 className="sethead">{t("iface.changes")}</h3>
            <ul>
              {earlier.map((c) => (
                <li key={`${c.at} ${c.by}`}>
                  <span>{changeText(t, c, who)}</span>
                  <time>{relTime(c.at, lang)}</time>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="setrow">
          <span className="if-name">
            {t("iface.restore")}
            <small>{t("iface.pins")}</small>
          </span>
          <button type="button" className="btn2 sm" aria-label={t("iface.restore")} onClick={() => void restoreInterface()}>
            {t("iface.restore.do")}
          </button>
        </div>
      </>
    );

  return (
    <div className="setcard if-settings">
      <h3 className="sethead">{t("iface.title")}</h3>
      <Choice label={t("iface.text")} value={l.text} options={TEXT_SIZES.map((v) => ({ value: v, label: t(`iface.text.${v}`) }))} onPick={(text) => look({ text })} />
      <Choice label={t("iface.density")} value={l.density} options={DENSITIES.map((v) => ({ value: v, label: t(`iface.density.${v}`) }))} onPick={(density) => look({ density })} />
      <Choice
        label={t("iface.corners")}
        value={corner}
        options={[{ value: "theme", label: t("iface.corners.theme") }, ...CORNERS.map((r) => ({ value: String(r), label: t(`iface.corners.${r}`) }))]}
        onPick={(v) => look({ radius: v === "theme" ? null : Number(v) })}
      />
      <Choice label={t("iface.side")} value={at.railSide} options={(["left", "right"] as const).map((v) => ({ value: v, label: t(`iface.side.${v}`) }))} onPick={(railSide) => layout({ railSide })} />
      <Choice label={t("iface.opens")} value={at.open} options={opens} onPick={(open) => layout({ open })} />
      {newest && (
        <div className="setrow">
          <span className="if-name">
            {changeText(t, newest, who)}
            <small>{relTime(newest.at, lang)}</small>
          </span>
          <button type="button" className="btn2 sm" onClick={() => void undoInterface()}>
            {t("shell.undo")}
          </button>
        </div>
      )}
      <button type="button" className="setrow setlink" aria-expanded={more} onClick={() => setMore(!more)}>
        {t("iface.more")}
        <span className={`setchev${more ? " open" : ""}`}>›</span>
      </button>
      {body}
      <p className="setnote if-ask">{t("iface.ask")}</p>
      {adding && (
        <BoardAdd
          kinds={["widget", "component"]}
          has={new Set(partsAt(parts, adding).map((p) => p.ref))}
          onClose={() => setAdding(null)}
          onAdd={(thing) => {
            const place = adding;
            changeInterface((now) => (partsAt(now.parts, place).some((p) => p.ref === thing.ref) ? null : { parts: [...now.parts, { place, ref: thing.ref, h: HEIGHTS[1].px }] }));
            setAdding(null);
          }}
        />
      )}
    </div>
  );
}
