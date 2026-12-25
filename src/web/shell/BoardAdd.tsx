import { useState } from "react";
import { SearchField } from "../Controls.tsx";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { matches } from "../screens.ts";
import { EmptyState, Loading } from "../States.tsx";
import { Dialog } from "../Window.tsx";
import { type Thing, useThings } from "./BoardCard.tsx";

/** Add to a dashboard: one searchable list of everything it can show. It stays open, so several go on in a row. */
export default function BoardAdd({ self, has, onAdd, onClose }: { self: string; has: Set<string>; onAdd: (t: Thing) => void; onClose: () => void }) {
  const { t } = useLang();
  const { things, ready } = useThings();
  const [q, setQ] = useState("");
  const found = [...things.values()].filter((x) => x.ref !== `dashboard:${self}` && matches(q, x.title, x.find, t(`board.kind.${x.kind}`)));
  return (
    <Dialog title={t("board.add")} onCancel={onClose}>
      <SearchField value={q} onChange={setQ} label={t("board.find")} autoFocus />
      <ul className="bd-pick">
        {found.map((x) => (
          <li key={x.ref}>
            <button type="button" onClick={() => onAdd(x)}>
              <span className="bd-ico" data-kind={x.kind}>{x.icon}</span>
              <span className="bd-pick-name">{x.title}</span>
              <span className="bd-quiet">{t(`board.kind.${x.kind}`)}</span>
              <span className="bd-pick-on">{has.has(x.ref) && <Glyph name="check" size={14} weight={1.8} />}</span>
              {has.has(x.ref) && <span className="sr-only">{t("board.onIt")}</span>}
            </button>
          </li>
        ))}
      </ul>
      {!found.length && (ready ? <EmptyState small title={t("board.none")} /> : <Loading small />)}
      <div className="actions">
        <button type="button" className="btn2 primary" onClick={onClose}>
          {t("board.done")}
        </button>
      </div>
    </Dialog>
  );
}
