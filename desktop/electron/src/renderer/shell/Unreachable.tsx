/**
 * A saved Space that cannot be reached. This computer's own Server, managed by the client
 * (src/shared/local-space.ts `ownDown`), is said to be stopped and has Start, or to run without answering and has Restart; one here that the
 * client does not manage names the command that starts it; one elsewhere has only Try Again.
 */
import { useEffect, useState } from "react";
import { hostOf, isLoopback } from "../../core/url.ts";
import { type LocalSpaceView, type OwnDown, ownDown, startByHand } from "../../shared/local-space.ts";
import type { Connection } from "../../shared/state.ts";
import { space, useShell, type Words } from "./bridge.ts";
import { Card } from "./Panels.tsx";
import { Progress } from "./Progress.tsx";

const startOwn = () => void space.invoke("localSpace.start");

/** Why this computer's own Space does not answer while it is `away`; undefined for any other Space. Looks at this computer again when it goes away: the client's own look is up to two minutes old. */
export function useOwnDown(conn: Connection | undefined, away: boolean): OwnDown | undefined {
  const { s } = useShell();
  const here = !!conn && isLoopback(hostOf(conn.url));
  useEffect(() => {
    if (away && here) void space.invoke("localSpace.refresh");
  }, [conn?.id, away, here]);
  return away && conn ? ownDown(conn, s.features["local-space"] as LocalSpaceView | undefined) : undefined;
}

const restartOwn = () => void space.invoke("localSpace.restart");

/** The same in one line, over what stays open of it, with what it offers to do. */
export function ownLine(w: Words, own: OwnDown): { say: string; act?: string; run?: () => void } {
  if (own.state === "starting") return { say: w.t("startingLocal") };
  if (own.state === "updating") return { say: w.t("ownUpdatingTitle") };
  const silent = own.state === "silent";
  return { say: own.error ? w.t("ownStartFailed", { error: own.error }) : w.t(silent ? "ownSilentLine" : "ownDownLine"), act: w.t(silent ? "localRestart" : "localStart"), run: silent ? restartOwn : startOwn };
}

export function UnreachableCard({ conn, detail, own }: { conn: Connection; detail: string; own: OwnDown | undefined }) {
  const { s, w } = useShell();
  const [open, setOpen] = useState(false);
  const again = () => void space.invoke("space.reload");
  if (own?.state === "stopped" || own?.state === "silent") {
    const silent = own.state === "silent";
    return (
      <Card
        title={w.t(silent ? "ownSilentTitle" : "ownDownTitle")}
        body={w.t(silent ? "ownSilentBody" : "ownDownBody")}
        more={
          <>
            {own.error && (
              <p className="form-err" role="alert">
                {w.t("ownStartFailed", { error: own.error })}
              </p>
            )}
            {open && <pre className="dk-tail">{detail}</pre>}
          </>
        }
      >
        <button className="btn2" aria-expanded={open} onClick={() => setOpen(!open)}>
          {w.t(open ? "hideDetails" : "viewDetails")}
        </button>
        {silent && (
          <button className="btn2" onClick={again}>
            {w.t("tryAgain")}
          </button>
        )}
        <button className="btn2 primary" onClick={silent ? restartOwn : startOwn}>
          {w.t(silent ? "localRestart" : "localStart")}
        </button>
      </Card>
    );
  }
  if (own)
    return <Card title={w.t(own.state === "starting" ? "startingLocal" : "ownUpdatingTitle")} body={own.state === "starting" ? w.t("ownStartingBody") : w.t("localUpdating", { v: own.version })} more={<Progress />} />;
  return (
    <Card title={w.t("unreachableTitle")} body={detail} hint={startByHand(conn, s.features["local-space"] as LocalSpaceView | undefined) ? w.t("unreachableLocalHint") : undefined}>
      <button className="btn2 primary" onClick={again}>
        {w.t("tryAgain")}
      </button>
    </Card>
  );
}
