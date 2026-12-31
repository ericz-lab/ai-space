/**
 * The client's settings as the new shell shows them (aispace-ui://settings/, src/main/settings-view.ts):
 * one section, laid over the content area of the Space's Settings page, whose menu, head and rail
 * stay around it. It wears the Space's theme and text size, and the stops at its two ends hand
 * Tab back to that page.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ClientSection } from "../../shared/client-settings.ts";
import type { SettingsShow } from "../../shared/settings-view.ts";
import type { ClientState } from "../../shared/state.ts";
import { space, StateContext, words } from "../shell/bridge.ts";
import { ClientSectionPage, SECTIONS } from "../shell/ClientSettings.tsx";
import { useLook } from "../shell/look.ts";
import "../../../../../src/web/styles.css";
import "../shell/shell.css";
import "../shell/client-settings.css";
import "./view.css";

const STOPS = "a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex='0']:not([data-edge])";

/** The first or the last thing Tab stops at. */
function enter(root: HTMLElement, at: "start" | "end"): void {
  const stops = [...root.querySelectorAll<HTMLElement>(STOPS)].filter((e) => e.checkVisibility());
  (at === "start" ? stops[0] : stops.at(-1))?.focus();
}

function SettingsView() {
  const [s, setS] = useState<ClientState | null>(null);
  const [show, setShow] = useState<SettingsShow | null>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void space.invoke("state.get").then(setS);
    // What was asked for before this page could hear of it.
    void space.invoke("clientSettings.open").then((first) => setShow((now) => now ?? first));
    const offs = [space.on("state", setS), space.on("clientSettings.show", setShow), space.on("clientSettings.enter", (at) => root.current && enter(root.current, at))];
    return () => offs.forEach((off) => off());
  }, []);
  useLook(s, s?.selected ? (s.looks[s.selected] ?? null) : null);
  const w = useMemo(() => (s ? words(s.lang, s.brand, s.phone) : null), [s?.lang, s?.brand, s?.phone]);
  // Told to show nothing, it keeps what it had, unseen: a half-written address is there again after a search.
  const last = useRef<ClientSection | null>(null);
  if (show?.section) last.current = show.section;
  const entry = SECTIONS.find((x) => x.id === last.current);
  useLayoutEffect(() => {
    if (!w || !show) return;
    document.title = entry ? w.t(entry.label) : "";
    let frame = requestAnimationFrame(() => (frame = requestAnimationFrame(() => void space.invoke("clientSettings.drawn", show.turn))));
    return () => cancelAnimationFrame(frame);
  }, [show, !!w]);
  // Tab at a stop goes on out of the page, or, from nowhere in it, to what is between the stops.
  const back = useRef(false);
  const stop = (edge: "start" | "end") => () => {
    if (back.current === (edge === "start")) void space.invoke("clientSettings.leave", edge);
    else if (root.current) enter(root.current, edge);
  };
  if (!s || !w || !show || !entry) return null;
  const seen = show.section !== null;
  return (
    <StateContext.Provider value={{ s, w }}>
      <div ref={root} className={`sh dk-settings${show.narrow ? " phone" : ""}`} style={seen ? undefined : { visibility: "hidden" }} onKeyDownCapture={(e) => (back.current = e.shiftKey)}>
        <span tabIndex={0} data-edge="start" onFocus={stop("start")} />
        <main className="sh-tool settings">
          <div className="setbody" key={entry.id}>
            <ClientSectionPage entry={entry} />
          </div>
        </main>
        <span tabIndex={0} data-edge="end" onFocus={stop("end")} />
      </div>
    </StateContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<SettingsView />);
