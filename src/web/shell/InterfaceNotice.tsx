/**
 * What the shell says about its own look (docs/interface.md#the-way-back): the notice of an agent's
 * change, with Undo, and the line over a page shown without the document.
 */
import { useEffect } from "react";
import type { Change } from "../../space/interface/types.ts";
import { Toast } from "../Controls.tsx";
import { type Key, localized, useLang } from "../i18n.ts";
import { useShell } from "./context.ts";
import { PLAIN_ASKED, PLAIN_PARAM, closeInterfaceFailed, closeInterfaceNotice, interfaceNow, restoreInterface, undoInterface, useInterface } from "./interface-data.ts";
import { isDefault, named } from "./interface-rules.ts";

const NOTICE_MS = 12_000;

/** Kept in the address while the person moves about, so a reload stays without the document. */
export const PLAIN_SEARCH = PLAIN_ASKED ? `?${PLAIN_PARAM}=default` : "";

/** "Director changed the colours"; `who` names an agent. */
export const changeText = (t: (k: Key, vars?: Record<string, string>) => string, c: Change, who: (agent: string) => string) =>
  t("iface.changed", { who: c.by === null ? t("iface.you") : who(c.by), what: named(c.what)?.map((w) => t(`iface.what.${w}`)).join(t("iface.and")) ?? t("iface.what") });

/** An agent's name as the shell shows it. */
export function useAgentName(): (agent: string) => string {
  const { lang } = useLang();
  const { agents } = useShell();
  return (id) => {
    const a = agents.find((x) => x.id === id);
    return a ? localized(lang, a).title : id;
  };
}

export function ChangeNotice() {
  const { t } = useLang();
  const who = useAgentName();
  const { notice, failed } = useInterface();
  useEffect(() => {
    if (!notice && !failed) return;
    const timer = setTimeout(failed ? closeInterfaceFailed : closeInterfaceNotice, NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice, failed]);
  if (failed) return <Toast>{t("shell.notSaved", { error: failed })}</Toast>;
  return notice && <Toast action={{ label: t("shell.undo"), onClick: () => void undoInterface() }}>{changeText(t, notice, who)}</Toast>;
}

/** Over the page while the defaults are drawn instead of the document. */
export function PlainLine() {
  const { t } = useLang();
  const { plain, view, doc } = useInterface();
  if (!plain) return null;
  const leave = () => (plain === "asked" ? location.assign(location.pathname + location.hash) : location.reload());
  const restore = async () => {
    await restoreInterface();
    if (!interfaceNow().failed) leave();
  };
  return (
    <div className="if-plain" role="status">
      <span>{t(plain === "asked" ? "iface.plain" : "iface.broken")}</span>
      {view && !isDefault(doc) && <button type="button" className="btn2 sm" onClick={() => void restore()}>{t("iface.restore")}</button>}
      <button type="button" className="btn2 sm" onClick={leave}>{t(plain === "asked" ? "iface.leave" : "iface.reload")}</button>
    </div>
  );
}
