import type { SessionView } from "../develop-api.ts";
import { useLang } from "../i18n.ts";

/** The Develop page's PullRequest tab (docs/develop.md#for-the-parts-that-follow): the branch's pull request: its checks and review comments. A placeholder until its part is built. */
export default function PullRequestPanel({ session }: { session: SessionView }) {
  const { t } = useLang();
  return (
    <div className="develop-panel-empty" data-tab="pr">
      <p className="develop-panel-title">{t("develop.tab.pr")}</p>
      <p className="develop-quiet">{t("develop.tab.prSoon")}</p>
      <p className="develop-panel-where" title={session.cwd}>{session.cwd}</p>
    </div>
  );
}
