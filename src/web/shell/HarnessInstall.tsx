import CliInstall, { INSTALL, InstallRefused, useCliInstall } from "../CliInstall.tsx";
import { useLang } from "../i18n.ts";
import { useShell } from "./context.ts";

const KIND = "claude-code";

/**
 * In the menu of what runs API models, in the place of the harness that is not there yet: it is installed from here and
 * can be chosen after. `peer`: the conversation runs on another computer, and it is installed there by hand.
 */
export default function HarnessInstall({ peer }: { peer: string | null }) {
  const { t } = useLang();
  const { reload } = useShell();
  // The Space looked again already, and found it: the models read anew say that it can be chosen.
  const now = useCliInstall(() => reload());
  const mine = now.installs.find((i) => i.kind === KIND);
  const { name, page } = INSTALL[KIND]!;
  return (
    <div className="tk-harness">
      <div>
        <span className="tk-menu-label">{name}<em>{t("talk.runMissing")}</em></span>
        {peer !== null ? <a className="tk-pill" href={page} target="_blank" rel="noreferrer">{t("talk.setup.install")}</a> : !mine && <button type="button" className="tk-pill" onClick={() => void now.start(KIND)}>{t("talk.setup.installOnly")}</button>}
      </div>
      {peer === null && mine && <CliInstall now={now} install={mine} />}
      {peer === null && !mine && now.failed && <InstallRefused failed={now.failed} />}
    </div>
  );
}
