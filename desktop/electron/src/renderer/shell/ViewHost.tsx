/**
 * Where a page in a WebContentsView goes (src/main/views.ts): this box reports its rectangle, and
 * the main process lays the view over it. The box is clear: until the view comes in front (once its
 * page has drawn) what was shown before stays visible through it. A tab whose page failed shows why
 * here instead (the view is taken away), with Try Again and Open in Browser.
 */
import { useEffect, useRef } from "react";
import type { LoadProblem } from "../../shared/app-view.ts";
import type { Key } from "../../shared/i18n.ts";
import type { TabView } from "../../shared/state.ts";
import { Card } from "./Panels.tsx";
import { space, useShell } from "./bridge.ts";
import { useFrozenView } from "./frozen-tab.ts";

const PROBLEM: Record<LoadProblem, Key> = { offline: "pageOffline", signin: "pageSignIn", error: "pageError", crashed: "pageCrashedTitle", empty: "pageEmpty", hung: "pageHung" };

export function ViewHost({ tab }: { tab?: TabView | undefined }) {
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
      {tab?.problem && (
        <Card title={w.t(PROBLEM[tab.problem])} body={tab.problem === "crashed" ? w.t("pageCrashed") : tab.url}>
          <button className="btn2" onClick={() => void space.invoke("tabs.command", tab.id, "browser")}>
            {w.t("openInBrowser")}
          </button>
          <button className="btn2 primary" onClick={() => void space.invoke("tabs.command", tab.id, "reload")}>
            {w.t("tryAgain")}
          </button>
        </Card>
      )}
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
