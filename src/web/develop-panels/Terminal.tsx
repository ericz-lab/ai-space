import type { SessionView } from "../develop-api.ts";
import { useLang } from "../i18n.ts";

/** The Develop page's Terminal tab (docs/develop.md#for-the-parts-that-follow): a shell in the session's directory. A placeholder until its part is built. */
export default function TerminalPanel({ session }: { session: SessionView }) {
  const { t } = useLang();
  return (
    <div className="develop-panel-empty" data-tab="terminal">
      <p className="develop-panel-title">{t("develop.tab.terminal")}</p>
      <p className="develop-quiet">{t("develop.tab.terminalSoon")}</p>
      <p className="develop-panel-where" title={session.cwd}>{session.cwd}</p>
    </div>
  );
}
