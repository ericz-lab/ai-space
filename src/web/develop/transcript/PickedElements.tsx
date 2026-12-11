import { useState } from "react";
import { useLang } from "../../i18n.ts";
import { CodeBlock } from "./Markdown.tsx";
import type { PickedView } from "./picked.ts";

/** The page's path for a chip, as the composer's chip shows it (`pickLabel`). */
function pathOf(url: string): string {
  try {
    const p = new URL(url).pathname;
    return p.length > 40 ? `${p.slice(0, 39)}…` : p || "/";
  } catch {
    return "/";
  }
}

/** What a picked element's chip opens to: its selector, page, box and text, its styles, its HTML (escaped, in a code block). */
export function PickedDetail({ pick }: { pick: PickedView }) {
  const { t } = useLang();
  return (
    <div className="develop-picked-detail">
      <dl>
        <dt>{t("develop.picked.selector")}</dt>
        <dd><code>{pick.selector}</code></dd>
        <dt>{t("develop.picked.page")}</dt>
        <dd>{pick.url || t("develop.picked.noPage")}</dd>
        <dt>{t("develop.picked.box")}</dt>
        <dd>{t("develop.picked.boxValue", { x: pick.box.x, y: pick.box.y, w: pick.box.w, h: pick.box.h })}</dd>
        {pick.text && (
          <>
            <dt>{t("develop.picked.text")}</dt>
            <dd>{pick.text}</dd>
          </>
        )}
      </dl>
      {pick.styles.length > 0 && (
        <table className="develop-picked-styles">
          <thead>
            <tr><th scope="col">{t("develop.picked.property")}</th><th scope="col">{t("develop.picked.value")}</th></tr>
          </thead>
          <tbody>
            {pick.styles.map(([k, v]) => (
              <tr key={k}><td>{k}</td><td>{v}</td></tr>
            ))}
          </tbody>
        </table>
      )}
      {pick.html && <CodeBlock lang="html" code={pick.html} />}
    </div>
  );
}

/** One picked element: a chip that opens its selector, page, box, styles and HTML. */
function PickedChip({ pick }: { pick: PickedView }) {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  const label = t("develop.preview.chip", { name: pick.name, path: pathOf(pick.url) });
  return (
    <li className={`develop-picked${open ? " open" : ""}`}>
      <button type="button" className="develop-pick-chip develop-picked-chip" aria-expanded={open} title={`${pick.selector}\n${pick.url}`} onClick={() => setOpen(!open)}>
        <span>{label}</span>
      </button>
      {open && <PickedDetail pick={pick} />}
    </li>
  );
}

/** The elements the person picked in the Preview tab and sent with the message (docs/develop.md#transcript). */
export function PickedElements({ picks }: { picks: PickedView[] }) {
  const { t } = useLang();
  return (
    <ul className="develop-picked-list" aria-label={t(picks.length === 1 ? "develop.picked.one" : "develop.picked.many", { n: picks.length })}>
      {picks.map((p, i) => <PickedChip key={i} pick={p} />)}
    </ul>
  );
}
