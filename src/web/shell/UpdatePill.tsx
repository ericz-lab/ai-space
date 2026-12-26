/**
 * The one notice of an update, over the rail's foot (docs/unified-shell.md#updates): the desktop client
 * starts again as its next version, or the page is loaded again when the Server serves a newer one. The
 * client's comes first, since it brings the page along. Where a press would cut something off, the pill
 * asks once in its own place, and forgets it when it is left.
 */
import { useEffect, useRef, useState } from "react";
import { Glyph } from "../Glyph.tsx";
import { type Key, useLang } from "../i18n.ts";
import { saveAll, wouldLose } from "../leaving.ts";
import { useNewerBuild } from "./build-watch.ts";
import { type ClientUpdate, updateLink, useClientUpdate } from "./client-update.ts";
import { useShell } from "./context.ts";

/** How long the question stands. */
const ASK_MS = 8000;

type Asking = "lose" | "busy" | null;
/** What the pill says; null while there is nothing to say. */
export function pillSays(client: ClientUpdate | null, newer: boolean, asking: Asking): Key | null {
  if (client) return asking === "lose" ? "shell.update.restartLose" : asking === "busy" ? "shell.update.restartBusy" : "shell.update.restart";
  return newer ? (asking ? "shell.update.refreshLose" : "shell.update.refresh") : null;
}

export default function UpdatePill({ narrow }: { narrow: boolean }) {
  const { returns } = useShell();
  return <Pill narrow={narrow} client={useClientUpdate()} newer={useNewerBuild(returns)} />;
}

export function Pill({ narrow, client, newer }: { narrow: boolean; client: ClientUpdate | null; newer: boolean }) {
  const { t } = useLang();
  const [asking, setAsking] = useState<Asking>(null);
  // The client said a restart would cut something off: only a press of this page's makes it a question here.
  const pressed = useRef(false);
  const asked = client?.asked ?? 0;
  useEffect(() => {
    if (pressed.current && asked > 0) setAsking("busy");
    pressed.current = false;
  }, [asked]);
  useEffect(() => {
    if (!asking) return;
    const timer = setTimeout(() => setAsking(null), ASK_MS);
    return () => clearTimeout(timer);
  }, [asking]);

  const say = pillSays(client, newer, asking);
  const press = () => {
    if (!asking && wouldLose()) return setAsking("lose");
    // What is typed is kept for the next page before this one goes.
    saveAll();
    if (!client) return location.reload();
    pressed.current = true;
    setAsking(null);
    location.href = updateLink(!!asking);
  };
  return (
    <div className="sh-update" role="status">
      {say && (
        <button type="button" className="sh-update-pill" title={narrow || asking ? t(say) : undefined} onClick={press} onBlur={() => setAsking(null)} onKeyDown={(e) => e.key === "Escape" && setAsking(null)}>
          <Glyph name={asking ? "question" : client ? "update" : "refresh"} size={16} weight={1.3} />
          <span className="sh-label">{t(say)}</span>
        </button>
      )}
    </div>
  );
}
