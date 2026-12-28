import { useEffect, useState } from "react";
import { peerApi } from "../api.ts";
import { type Trouble, calmly, connection } from "../connection.ts";
import { useLang } from "../i18n.ts";

/**
 * The one line that says the page is cut off, and where (docs/unified-shell.md#connection). It lies
 * over the page, so nothing under it moves. `away`: the open conversation's machine, when the list
 * says it is not there.
 */
export default function ConnectionLine({ away }: { away: string | null }) {
  const { t } = useLang();
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  useEffect(() => calmly(connection, setTrouble), []);
  useEffect(() => {
    if (!away) return;
    const machine = connection.wants(peerApi(away, "/conversations"));
    machine.down(502);
    return machine.leave;
  }, [away]);
  const words = trouble && (trouble.leg === "machine" ? t("shell.net.machine", { name: trouble.name }) : t(`shell.net.${trouble.leg}`));
  // Always there, so that a screen reader hears what appears in it.
  return <div className="sh-net" role="status">{words && <span><i aria-hidden="true" />{words}</span>}</div>;
}
