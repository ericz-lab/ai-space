import { useState } from "react";
import type { RefKind } from "../../space/dashboards/types.ts";
import { SearchField } from "../Controls.tsx";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { matches } from "../screens.ts";
import { EmptyState, Loading } from "../States.tsx";
import { Dialog } from "../Window.tsx";
import { type Thing, useThings } from "./BoardCard.tsx";
import { useShell } from "./context.ts";

/** Add to a dashboard, or to a place of the shell: one searchable list of what it can show (`kinds`, else everything). It stays open, so several go on in a row. */
export default function BoardAdd({ self, kinds, has, onAdd, onClose }: { self?: string; kinds?: RefKind[]; has: Set<string>; onAdd: (t: Thing) => void; onClose: () => void }) {
  const { t } = useLang();
  const { things, ready } = useThings();
  const [q, setQ] = useState("");
  const { go } = useShell();
  const offered = [...things.values()].filter((x) => (!kinds || kinds.includes(x.kind)) && x.ref !== `dashboard:${self}`);
  const found = offered.filter((x) => matches(q, x.title, x.find, t(`board.kind.${x.kind}`)));
  const toStore = () => {
    onClose();
    go({ at: "tool", name: "store" });
  };
  return (
    <Dialog title={t("board.add")} onCancel={onClose}>
      {(offered.length > 0 || !ready) && <SearchField value={q} onChange={setQ} label={t("board.find")} autoFocus />}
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
      {!ready && !found.length && <Loading small />}
      {ready && offered.length > 0 && !found.length && <EmptyState small title={t("board.none")} />}
      {/* A new Space has nothing to choose from: the way to the first card, not a search that finds nothing. */}
      {ready && !offered.length && <EmptyState title={t("board.nothing")} hint={t("board.nothingHint")} action={{ label: t("board.home.store"), onClick: toStore }} />}
      <div className="actions">
        <button type="button" className="btn2 primary" onClick={onClose}>
          {t("board.done")}
        </button>
      </div>
    </Dialog>
  );
}
