/**
 * The web panel of each saved Space with an older Server (docs/electron-desktop.md#a-space-with-the-new-shell), in a frame of its own origin (src/shared/scheme.ts): the
 * panel's own page, unchanged, with its screens, edge navigation, library, command box and
 * settings; the library is the page left of home, the bar's Panel tab (TopBar.tsx) brings the
 * screens back, and the panel draws no dock (src/renderer/panel/host.ts). A Space's frame stays loaded once shown, so switching back keeps where the person was;
 * it loads again after a sign-in or Reload (`panelEpoch`).
 *
 * Over the frame, only when the panel cannot help itself, the client's card in the panel's own
 * dialog style: the access layer's sign-in (the panel's requests come back turned away), a Space
 * that cannot be reached and has nothing kept, one that is not an ai-space. A Space that cannot be
 * reached but whose last answers are kept shows them, under a line saying so. The Space's own
 * sign-in (builtin auth) is the panel's card, inside the frame.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { hostOf } from "../../core/url.ts";
import { spaceOrigin } from "../../shared/scheme.ts";
import type { Connection, SpaceStatus } from "../../shared/state.ts";
import { ago, space, useShell } from "./bridge.ts";
import { UnpairedCard } from "./Pairing.tsx";
import { ownLine, UnreachableCard, useOwnDown } from "./Unreachable.tsx";

export function Panels({ shown, onDrawn }: { shown: boolean; onDrawn: () => void }) {
  const { s } = useShell();
  const [visited, setVisited] = useState<string[]>([]);
  useEffect(() => {
    if (s.selected && !visited.includes(s.selected)) setVisited((v) => [...v, s.selected!]);
  }, [s.selected, visited]);
  return (
    // Hidden, not removed from the layout (`display: none`), while a tab covers it: shown again, its
    // page goes on where it was, without starting its animations over.
    <div className="dk-panels" style={shown ? undefined : { visibility: "hidden" }} aria-hidden={!shown || undefined}>
      {s.connections
        // A Space with the new shell shows its own page in a view instead (ViewHost.tsx `ShellHost`); one not known yet waits for its first answer.
        .filter((c) => s.fronts[c.id] === "classic" || (!s.fronts[c.id] && (s.status[c.id]?.kind ?? "connecting") !== "connecting"))
        .filter((c) => visited.includes(c.id) || c.id === s.selected)
        .map((c) => (
          <Frame key={`${c.id}:${s.panelEpoch[c.id] ?? 0}`} conn={c} on={c.id === s.selected} onDrawn={onDrawn} />
        ))}
    </div>
  );
}

function Frame({ conn, on, onDrawn }: { conn: Connection; on: boolean; onDrawn: () => void }) {
  const { s } = useShell();
  const status = s.status[conn.id] ?? { kind: "connecting" };
  const ref = useRef<HTMLIFrameElement>(null);
  const petOff = !!(s.features.deskPet as { panelPetHidden?: boolean } | undefined)?.panelPetHidden;
  // The client's language and light/dark mode as the frame loads. A later change reaches it live
  // (index.ts `pushLang`, `pushMode`), so they are read again only when the address changes for another
  // reason: a new address would load the panel again, under the person picking one in its Settings.
  const { lang, mode } = useMemo(() => ({ lang: s.settings.language, mode: s.settings.appearance }), [petOff]);
  return (
    <div className="dk-frame" hidden={!on}>
      <iframe
        ref={ref}
        title={conn.name}
        src={`${spaceOrigin(conn.id)}/?desktop-lang=${lang}&desktop-mode=${mode}${petOff ? "&desktop-pet=off" : ""}`}
        allow={`microphone ${spaceOrigin(conn.id)}; clipboard-write ${spaceOrigin(conn.id)}`}
        onLoad={() => on && setTimeout(onDrawn, 400)}
      />
      {on && <StatusCard conn={conn} status={status} />}
    </div>
  );
}

function StatusCard({ conn, status }: { conn: Connection; status: SpaceStatus }) {
  const { w } = useShell();
  const browser = () => void space.invoke("shell.openExternal", conn.url);
  const retry = () => void space.invoke("space.reload");
  const own = useOwnDown(conn, status.kind === "unreachable");
  if (status.kind === "unreachable" && status.lastKnownAt) {
    const mine = own && ownLine(w, own);
    return (
      <div className="dk-banner" role="status">
        <span>{mine ? mine.say : w.t("lastKnownBanner", { name: conn.name, when: ago(w.lang, status.lastKnownAt) })}</span>
        {(!mine || mine.act) && (
          <button className="btn2" onClick={mine ? mine.run : retry}>
            {mine ? mine.act : w.t("retry")}
          </button>
        )}
      </div>
    );
  }
  if (status.kind === "signin" && status.via === "access") {
    return (
      <Card title={w.t("signInTitle")} body={w.t("signInAccessBody", { host: hostOf(conn.url) })}>
        <button className="btn2" onClick={browser}>
          {w.t("openInBrowser")}
        </button>
        <button className="btn2 primary" onClick={() => void space.invoke("space.signIn")}>
          {w.t("signIn")}
        </button>
      </Card>
    );
  }
  if (status.kind === "unpaired") return <UnpairedCard key={conn.id} conn={conn} />;
  if (status.kind === "unreachable") return <UnreachableCard conn={conn} detail={status.detail} own={own} />;
  if (status.kind === "incompatible") {
    return (
      <Card title={w.t("incompatibleTitle")} body={status.detail}>
        <button className="btn2" onClick={browser}>
          {w.t("openInBrowser")}
        </button>
        <button className="btn2 primary" onClick={retry}>
          {w.t("tryAgain")}
        </button>
      </Card>
    );
  }
  return null;
}

/** The panel's own dialog (src/web/styles.css `.overlay` and `.modal`), held inside the window's body. */
export function Card({ title, body, hint, more, children }: { title: string; body?: string; hint?: string | undefined; /** Between the words and the buttons. */ more?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="overlay dk-overlay">
      <div className="modal dk-card" role="alertdialog" aria-label={title}>
        <h3>{title}</h3>
        {body && <p className="dk-card-body">{body}</p>}
        {hint && <p className="form-hint">{hint}</p>}
        {more}
        {children && <div className="actions">{children}</div>}
      </div>
    </div>
  );
}
