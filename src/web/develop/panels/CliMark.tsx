import { useLang } from "../../i18n.ts";
import { LOCALE } from "../../messages.ts";
import { type Stretch, clockOf } from "./cli-rules.ts";

/** A stretch the session spent in its CLI, between the turns (docs/develop.md#chat-or-cli): its times, and usage as unknown. */
export function CliMark({ stretch }: { stretch: Stretch }) {
  const { t, lang } = useLang();
  const locale = LOCALE[lang];
  const from = clockOf(stretch.from, locale);
  return (
    <div className="dcli-mark" role="note">
      <span className="dcli-mark-line" aria-hidden="true" />
      <span className="dcli-mark-text">
        {stretch.to ? t("develop.cli.stretch", { from, to: clockOf(stretch.to, locale) }) : t("develop.cli.stretchOpen", { from })}
        <span className="dcli-mark-usage" title={t("develop.cli.usageWhy")}> · {t("develop.cli.usageUnknown")}</span>
      </span>
      <span className="dcli-mark-line" aria-hidden="true" />
    </div>
  );
}

