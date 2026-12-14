import type { ReactNode } from "react";
import type { AppInfo } from "./api.ts";
import type { Key } from "./i18n.ts";
import { Icon } from "./Tiles.tsx";

// One machine's apps as a list of lines under Settings, one per app, for reading; a click opens the
// app's page. Settings › Models (AppModels.tsx) and the tasks page (Tasks.tsx) show it, each with
// its own summary of the app.

/** An app's title and icon as `GET /api/apps?all=1` names it, so headless and hidden apps still get one. */
export type AppLabel = { title: string; i18n?: AppInfo["i18n"]; icon: string };
/** The translator the lists take, as `useLang` gives it. */
export type T = (key: Key, vars?: Record<string, string | number>) => string;

/** What a line says of its app: `after` follows the title (the model it runs on), `meta` is the line under it. */
export type AppSummary = { after?: ReactNode; meta: ReactNode };

/** `heading` names the machine (on a hub, a peer's apps follow under its name); `note` says why a machine has none. */
export function AppGroupList<G extends { key: string; title: string; icon: string }>({ groups, onOpen, summary, heading, note }: { groups: G[]; onOpen: (key: string) => void; summary: (g: G) => AppSummary; heading?: string; note?: string }) {
  if (groups.length === 0 && !note) return null;
  return (
    <section className="task-group app-model-list">
      {heading && (
        <div className="task-app">
          <span className="svc-name">{heading}</span>
        </div>
      )}
      {note && <p className="task-note">{note}</p>}
      {groups.map((g) => {
        const s = summary(g);
        return (
          <div key={g.key} className="taskrow">
            <button className="task-main app-model-row" data-app={g.key} onClick={() => onOpen(g.key)}>
              <span className="svc-ico">
                <Icon icon={g.icon} fallback="📦" />
              </span>
              <span className="task-text">
                <span className="task-line">
                  <span className="task-name">{g.title}</span>
                  {s.after}
                </span>
                <span className="task-meta">{s.meta}</span>
              </span>
              <span className="app-model-chev" aria-hidden="true">›</span>
            </button>
          </div>
        );
      })}
    </section>
  );
}
