import { useEffect, useState } from "react";
import { useLang } from "./i18n.ts";
import { browserStorage, stored } from "./storage.ts";

// Ways between the screens: an edge on either side that shows its button under the pointer (a faint
// handle stays visible so the way is there without hovering), a dock at the bottom with the
// library, home and one icon per screen, a search button, and a first-use hint. With a mouse the
// dock stays out of sight until the pointer comes near the bottom of the window (or the keyboard
// focus enters it); other touch screens always show it. A phone shows no dock: the same buttons
// stand in a row at the top of the page instead (PhoneNav), which scrolls with it and covers nothing.
// Position -1 is the library; 0 is home; the operator's screens follow.
// Under a host with a bar of its own (App.tsx HOST_NAV) there is no dock and no hint: only the
// edges (ScreenEdges), each page of the row with its own (Pager.tsx), the library's included.

const HINT_KEY = "panel-screens-hint";
/** How close to the bottom of the window, in px, the pointer brings the dock up. */
const DOCK_ZONE = 110;
/** Without storage the hint counts as seen: it could never be put away for good. */
const hintSeen = () => browserStorage() === null || stored.get(HINT_KEY) === "1";

type NavProps = {
  pos: number;
  /** Display names of the screens, home first. */
  names: string[];
  onGo: (pos: number) => void;
  onSearch: () => void;
};

export default function ScreenNav({ pos, names, onGo, onNew, onSearch }: NavProps & { onNew: () => void }) {
  const { t } = useLang();
  const [hint, setHint] = useState(() => !hintSeen());
  const dismiss = () => {
    setHint(false);
    stored.set(HINT_KEY, "1");
  };
  const [near, setNear] = useState(false);
  useEffect(() => {
    const move = (e: MouseEvent) => setNear(window.innerHeight - e.clientY <= DOCK_ZONE);
    const leave = () => setNear(false);
    document.addEventListener("mousemove", move);
    document.documentElement.addEventListener("mouseleave", leave);
    return () => {
      document.removeEventListener("mousemove", move);
      document.documentElement.removeEventListener("mouseleave", leave);
    };
  }, []);
  return (
    <>
      <ScreenEdges pos={pos} names={names} onGo={onGo} onNew={onNew} />
      <nav className={`dock${near || hint ? " shown" : ""}`} aria-label={t("screens.nav")}>
        <ScreenButtons pos={pos} names={names} onGo={onGo} onNew={onNew} onSearch={onSearch} />
      </nav>
      {hint && (
        <div className="screens-hint" role="note">
          <span>{t("screens.hint")}</span>
          <button className="btn2" onClick={dismiss}>
            {t("screens.gotIt")}
          </button>
        </div>
      )}
    </>
  );
}

/** An edge's round button. Its sign is drawn, not a letter: a font puts that off the circle's middle. */
const EdgeButton = ({ d }: { d: string }) => (
  <span className="edge-btn">
    <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  </span>
);

/** The edges of the page at `pos`: the page before it (the library has none), and the next one or a new screen. */
export function ScreenEdges({ pos, names, onGo, onNew }: Omit<NavProps, "onSearch"> & { onNew: () => void }) {
  const { t } = useLang();
  const last = names.length - 1;
  const prevName = pos === 0 ? t("screens.library") : names[pos - 1];
  const nextName = pos < last ? names[pos + 1] : null;
  const label = (name: string | undefined) => t("screens.goTo", { name: name ?? "" });
  return (
    <>
      {pos >= 0 && (
        <button className="edge left" onClick={() => onGo(pos - 1)} aria-label={label(prevName)}>
          <i className="edge-handle" />
          <EdgeButton d="M15.25 5.5 8.75 12l6.5 6.5" />
        </button>
      )}
      {nextName !== null ? (
        <button className="edge right" onClick={() => onGo(pos + 1)} aria-label={label(nextName)}>
          <i className="edge-handle" />
          <EdgeButton d="M8.75 5.5l6.5 6.5-6.5 6.5" />
        </button>
      ) : (
        <button className="edge right" onClick={onNew} aria-label={t("screens.new")}>
          <i className="edge-handle" />
          <EdgeButton d="M12 5v14M5 12h14" />
        </button>
      )}
    </>
  );
}

/** The library, home, one monitor per screen and search: the dock's buttons, and the phone's row. */
function ScreenButtons({ pos, names, onGo, onNew, onSearch }: NavProps & { onNew: () => void }) {
  const { t } = useLang();
  return (
    <>
      <button className={`dock-btn${pos === -1 ? " on" : ""}`} onClick={() => onGo(-1)} aria-label={t("screens.library")} aria-current={pos === -1 ? "page" : undefined}>
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <rect x="2.5" y="2.5" width="6" height="6" rx="1.6" />
          <rect x="11.5" y="2.5" width="6" height="6" rx="1.6" />
          <rect x="2.5" y="11.5" width="6" height="6" rx="1.6" />
          <rect x="11.5" y="11.5" width="6" height="6" rx="1.6" />
        </svg>
      </button>
      <button className={`dock-btn${pos === 0 ? " on" : ""}`} onClick={() => onGo(0)} aria-label={names[0]} aria-current={pos === 0 ? "page" : undefined}>
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M3 9.2 10 3l7 6.2V17a.5.5 0 0 1-.5.5h-4v-5h-5v5h-4A.5.5 0 0 1 3 17z" />
        </svg>
      </button>
      {/* The operator's screens: a monitor, in the line style of the other dock icons. */}
      {names.slice(1).map((n, i) => (
        <button key={i} className={`dock-btn dock-screen${pos === i + 1 ? " on" : ""}`} onClick={() => onGo(i + 1)} aria-label={n} aria-current={pos === i + 1 ? "page" : undefined}>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <rect x="2.5" y="3.5" width="15" height="10" rx="2" />
            <path d="M10 13.5V17M6.5 17h7" />
          </svg>
        </button>
      ))}
      {/* A touch screen has no right edge to hover: a new screen is made from here as well. */}
      <button className="dock-btn" onClick={onNew} aria-label={t("screens.new")} title={t("screens.new")}>
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M10 4.5v11M4.5 10h11" />
        </svg>
      </button>
      <span className="dock-sep" />
      <button className="dock-btn" onClick={onSearch} aria-label={t("screens.search")} aria-keyshortcuts="Meta+K Control+K">
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="8.5" cy="8.5" r="5" />
          <path d="m12.5 12.5 4.5 4.5" />
        </svg>
      </button>
    </>
  );
}

/**
 * A phone's way between the screens: the dock's buttons in a row at the top of the page, in its
 * flow, so nothing floats over what is being read. The stylesheet shows it on a phone only (a
 * touch screen 640 px wide or less), where it hides the dock.
 */
export function PhoneNav(props: NavProps & { onNew: () => void }) {
  const { t } = useLang();
  return (
    <nav className="phone-nav" aria-label={t("screens.nav")}>
      <ScreenButtons {...props} />
    </nav>
  );
}
