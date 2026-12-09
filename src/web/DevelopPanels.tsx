import { type ComponentType, useRef } from "react";
import type { SessionView } from "./develop-api.ts";
import ChangesPanel from "./develop-panels/Changes.tsx";
import FilesPanel from "./develop-panels/Files.tsx";
import PullRequestPanel from "./develop-panels/PullRequest.tsx";
import TerminalPanel from "./develop-panels/Terminal.tsx";
import { type Key, useLang } from "./i18n.ts";
import { IconButton } from "./Window.tsx";

/**
 * The Develop page's right panel (docs/develop.md#the-page): a tab strip over one tab's body. Each
 * tab is one file in `develop-panels/`, given the open session; a later part replaces its file and
 * adds nothing here but, at most, a line in `TABS`. On a phone the panel is a sheet over the page.
 */
export type PanelTab = "changes" | "files" | "terminal" | "pr";

const TABS: { id: PanelTab; label: Key; Body: ComponentType<{ session: SessionView }> }[] = [
  { id: "changes", label: "develop.tab.changes", Body: ChangesPanel },
  { id: "files", label: "develop.tab.files", Body: FilesPanel },
  { id: "terminal", label: "develop.tab.terminal", Body: TerminalPanel },
  { id: "pr", label: "develop.tab.pr", Body: PullRequestPanel },
];

export default function DevelopPanels({ session, tab, onTab, onClose }: { session: SessionView | null; tab: PanelTab; onTab: (tab: PanelTab) => void; onClose: () => void }) {
  const { t } = useLang();
  const strip = useRef<HTMLDivElement>(null);
  const current = TABS.find((x) => x.id === tab) ?? TABS[0]!;
  // Arrow keys move between the tabs, as a tab list does.
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const at = TABS.findIndex((x) => x.id === current.id);
    const next = TABS[(at + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length]!;
    onTab(next.id);
    strip.current?.querySelector<HTMLButtonElement>(`[data-tab="${next.id}"]`)?.focus();
  };
  return (
    <aside className="develop-panels" aria-label={t("develop.panels")}>
      <div className="develop-tabs" role="tablist" ref={strip} onKeyDown={onKey}>
        {TABS.map((x) => (
          <button key={x.id} type="button" role="tab" data-tab={x.id} aria-selected={x.id === current.id} tabIndex={x.id === current.id ? 0 : -1} className={`develop-tab${x.id === current.id ? " on" : ""}`} onClick={() => onTab(x.id)}>
            {t(x.label)}
          </button>
        ))}
        <IconButton icon="close" label={t("develop.panelsClose")} className="develop-panels-x" onClick={onClose} />
      </div>
      <div className="develop-tabbody" role="tabpanel">
        {session ? <current.Body session={session} /> : <p className="develop-quiet develop-panel-none">{t("develop.panelsNone")}</p>}
      </div>
    </aside>
  );
}
