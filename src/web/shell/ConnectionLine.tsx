import { useEffect, useState } from "react";
import { peerApi } from "../api.ts";
import { type Trouble, calmly, connection } from "../connection.ts";
import { gate, signInAgain } from "../gate.ts";
import { useLang } from "../i18n.ts";
import { saveAll, wouldLose } from "../leaving.ts";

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
  const words = trouble && (trouble.leg === "machine" ? t("shell.net.machine", { name: trouble.name }) : t(`shell.net.${trouble.leg}`, { host: location.hostname }));
  // Always there, so that a screen reader hears what appears in it.
  return <div className="sh-net" role="status">{words && <span><i aria-hidden="true" />{words}{trouble.leg === "signin" && <SignInAgain />}</span>}</div>;
}

/** The access layer's login is a page of its own, so this one goes: what is typed and unsent is kept for when it is back. */
function SignInAgain() {
  const { t } = useLang();
  const [asking, setAsking] = useState(false);
  const press = async () => {
    // Pictures too large to be kept.
    if (!asking && wouldLose()) return setAsking(true);
    saveAll();
    // Signed in meanwhile, in another tab: the page goes on. No network: it would only be gone.
    await gate.look(true);
    if (gate.shut === "page") signInAgain();
  };
  return <button type="button" onClick={() => void press()} onBlur={() => setAsking(false)}>{t(asking ? "shell.update.refreshLose" : "shell.net.signInAgain")}</button>;
}
