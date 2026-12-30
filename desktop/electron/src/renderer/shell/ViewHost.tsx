/**
 * Where a page in a WebContentsView goes (src/main/views.ts): this box reports its rectangle, and
 * the main process lays the view over it. The box is clear: until the view comes in front (once its
 * page has drawn) what was shown before stays visible through it. A tab whose page failed shows why
 * here instead (the view is taken away), with Try Again and Open in Browser.
 */
import { type ReactNode, useEffect, useRef } from "react";
import { hostOf, sameOrigin } from "../../core/url.ts";
import type { LoadProblem } from "../../shared/app-view.ts";
import type { Key } from "../../shared/i18n.ts";
import type { TabView } from "../../shared/state.ts";
import { Card } from "./Panels.tsx";
import { space, useShell } from "./bridge.ts";
import { useFrozenView } from "./frozen-tab.ts";
import { UnpairedCard } from "./Pairing.tsx";
import { ownLine, UnreachableCard, useOwnDown } from "./Unreachable.tsx";

const PROBLEM: Record<LoadProblem, Key> = { offline: "pageOffline", signin: "pageSignIn", unpaired: "unpairedState", error: "pageError", crashed: "pageCrashedTitle", empty: "pageEmpty", hung: "pageHung" };

export function ViewHost({ tab, card }: { tab?: TabView | undefined; /** In place of the tab's own card, while it has a problem. */ card?: ReactNode }) {
  const { w } = useShell();
  const ref = useRef<HTMLDivElement>(null);
  // The tab's picture while a card of the window's page is open over it (its view is off the window then).
  const frozen = useFrozenView();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const report = () => {
      const r = el.getBoundingClientRect();
      void space.invoke("view.bounds", { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) });
    };
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    window.addEventListener("resize", report);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", report);
      void space.invoke("view.bounds", null);
    };
  }, []);
  return (
    <div className={`dk-view${tab?.problem ? " problem" : ""}`} ref={ref}>
      {frozen && tab && !tab.problem && <img className="dk-view-frozen" src={frozen} alt="" draggable={false} />}
      {tab?.problem && (card || (
        <Card title={w.t(PROBLEM[tab.problem])} body={tab.problem === "crashed" ? w.t("pageCrashed") : tab.url}>
          <button className="btn2" onClick={() => void space.invoke("tabs.command", tab.id, "browser")}>
            {w.t("openInBrowser")}
          </button>
          <button className="btn2 primary" onClick={() => void space.invoke("tabs.command", tab.id, "reload")}>
            {w.t("tryAgain")}
          </button>
        </Card>
      ))}
    </div>
  );
}

/**
 * The Space's own page, the new shell, as its panel (docs/electron-desktop.md#a-space-with-the-new-shell). A line over
 * it says what the page cannot: that the Space went out of reach (what is open stays), that its access
 * layer wants a sign-in, or whose page asks for one. One that could not load at all is a card, and so is a Space
 * that does not know this computer any more.
 */
export function ShellHost() {
  const { s, w } = useShell();
  const conn = s.connections.find((c) => c.id === s.selected);
  const tab = s.shell;
  const status = conn && s.status[conn.id];
  const failed = tab?.problem === "offline" || (tab?.problem === "error" && status?.kind === "unreachable");
  const own = useOwnDown(conn, failed || status?.kind === "unreachable");
  if (conn && (status?.kind === "unpaired" || tab?.problem === "unpaired"))
    return (
      <div className="dk-signin">
        <div className="dk-view problem">
          <UnpairedCard key={conn.id} conn={conn} />
        </div>
      </div>
    );
  if (!conn || !tab) return null;
  const mine = own && ownLine(w, own);
  const name = conn.name;
  const away = !tab.problem && /^https?:/.test(tab.url) && !sameOrigin(tab.url, conn.url);
  const line = away
    ? { say: `${w.t("signingIn", { name })} · ${hostOf(tab.url)}` }
    : tab.problem
      ? null
      : mine
        ? mine
        : status?.kind === "unreachable"
          ? { say: w.t("outOfReach", { name }), act: w.t("retry"), run: () => void space.invoke("space.look") }
          : status?.kind === "signin" && status.via === "access"
            ? { say: w.t("signedOutOf", { name }), act: w.t("signIn"), run: () => void space.invoke("space.signIn") }
            : null;
  const unreachable = failed && <UnreachableCard conn={conn} detail={status?.kind === "unreachable" ? status.detail : conn.url} own={own} />;
  return (
    <div className="dk-signin">
      {line && (
        <div className="dk-signin-head" role="status">
          <span>{line.say}</span>
          {line.act && (
            <button className="btn2" onClick={line.run}>
              {line.act}
            </button>
          )}
        </div>
      )}
      <ViewHost key={conn.id} tab={tab} card={unreachable} />
    </div>
  );
}

/** The Space's own page for an access layer's sign-in, under a line naming it, with Cancel. */
export function SignInHost() {
  const { s, w } = useShell();
  const conn = s.connections.find((c) => c.id === s.selected);
  return (
    <div className="dk-signin">
      <div className="dk-signin-head">
        <span>{w.t("signingIn", { name: conn?.name ?? "" })}</span>
        <button className="btn2" onClick={() => void space.invoke("nav.go", "/")}>
          {w.p("common.cancel")}
        </button>
      </div>
      <ViewHost />
    </div>
  );
}
