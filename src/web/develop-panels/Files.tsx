import type { SessionView } from "../develop-api.ts";
import { useLang } from "../i18n.ts";

/** The Develop page's Files tab (docs/develop.md#for-the-parts-that-follow): the session's directory as a tree, a file to read, @ to name one in a message. A placeholder until its part is built. */
export default function FilesPanel({ session }: { session: SessionView }) {
  const { t } = useLang();
  return (
    <div className="develop-panel-empty" data-tab="files">
      <p className="develop-panel-title">{t("develop.tab.files")}</p>
      <p className="develop-quiet">{t("develop.tab.filesSoon")}</p>
      <p className="develop-panel-where" title={session.cwd}>{session.cwd}</p>
    </div>
  );
}
