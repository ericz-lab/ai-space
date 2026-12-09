import type { SessionView } from "../develop-api.ts";
import { useLang } from "../i18n.ts";

/** The Develop page's Changes tab (docs/develop.md#for-the-parts-that-follow): the session's changes against where it started: files, hunks, staging and a commit. A placeholder until its part is built. */
export default function ChangesPanel({ session }: { session: SessionView }) {
  const { t } = useLang();
  return (
    <div className="develop-panel-empty" data-tab="changes">
      <p className="develop-panel-title">{t("develop.tab.changes")}</p>
      <p className="develop-quiet">{t("develop.tab.changesSoon")}</p>
      <p className="develop-panel-where" title={session.cwd}>{session.cwd}</p>
    </div>
  );
}
