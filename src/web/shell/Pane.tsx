/**
 * The right pane (docs/unified-shell.md): what a conversation is about, in tabs beside it. It shares
 * the page's sheet, its edge drags, and a phone draws it over the page. Shell.tsx keeps which tabs a
 * page has; a tab stays mounted once it was shown, so an app beside a conversation keeps its state.
 */
import { useEffect, useRef, useState } from "react";
import { decodeValue, object, string } from "../../space/decode.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { getJson } from "../api.ts";
import { onTabKeys } from "../Controls.tsx";
import { localized, useLang } from "../i18n.ts";
import { IconButton } from "../Window.tsx";
import AppView from "./AppView.tsx";
import CodeTab from "./CodeTab.tsx";
import ComponentFrame from "./ComponentFrame.tsx";
import PageView from "./PageView.tsx";
import { usePageAt } from "./page-links.ts";
import { useFraming } from "./client-frames.ts";
import { useShell } from "./context.ts";
import { EntryIcon, appAgent, appEntry } from "./entries.tsx";
import type { PaneTab } from "./route.ts";
import { type PaneState, tabKey, withoutTab } from "./shell-rules.ts";
import Talk from "./Talk.tsx";
import { AgentMark } from "./TalkBlocks.tsx";
import { agentOf } from "./talk-live.ts";
import { talkTitle } from "./talk-title.ts";

/** The pane's share of the sheet, beside an app too, and how far its edge goes. */
export const PANE = { share: 0.5, app: 0.36, min: 0.25, max: 0.7, step: 0.04 };
export const clampShare = (n: number) => Math.min(PANE.max, Math.max(PANE.min, Number.isFinite(n) ? n : PANE.share));

/** Up to this width the app's controls get a line of their own when they do not fit in the head; a wider head scrolls them. */
const SLIM = 480;

/** Marks the head `two` while the app's controls stand on a second line. Measured in one line, before anything is painted. */
function useSecondLine(head: HTMLElement | null) {
  useEffect(() => {
    if (!head) return;
    const fit = () => {
      head.classList.remove("two");
      const items = head.clientWidth <= SLIM ? head.querySelector(".sh-bar-items") : null;
      head.classList.toggle("two", !!items && items.scrollWidth > items.clientWidth);
    };
    const size = new ResizeObserver(fit), words = new MutationObserver(fit);
    size.observe(head);
    words.observe(head, { childList: true, characterData: true, subtree: true });
    return () => (size.disconnect(), words.disconnect());
  }, [head]);
}

const component = object({ component: object({ title: string }) });

/** A tab's name: an app's, a conversation's, a component's title once it is read, or what a code tab shows. */
function useTabName(tab: PaneTab): string {
  const { lang, t } = useLang();
  const { apps, agents, conversations } = useShell();
  const [title, setTitle] = useState("");
  const page = usePageAt(tab.kind === "page" ? tab.id : null);
  const id = tab.kind === "component" ? tab.id : "";
  useEffect(() => {
    if (!id) return;
    const path = `/api/components/${encodeURIComponent(id)}`;
    getJson<unknown>(path).then((d) => setTitle(decodeValue(d, component, path).component.title)).catch(() => {});
  }, [id]);
  if (tab.kind === "page") return page?.title || tab.id;
  if (tab.kind === "app") {
    const app = apps.find((a) => a.id === tab.id);
    return app ? appEntry(app, lang).title : tab.id;
  }
  if (tab.kind === "talk") {
    // A child is known by who does the work; what it is about stands in its menu and the tooltip.
    const c = conversations.find((x) => x.id === tab.id), who = c?.parentId ? agentOf(agents, c) : undefined;
    return who ? localized(lang, who).title : (c && talkTitle(c)) || t("shell.untitled");
  }
  return title || t(tab.kind === "start" ? "shell.app.talk" : `shell.tab.${tab.kind}`);
}

export default function Pane({ pane, share, usual, onShare, onPane, onBegun, onAdd, onClose }: {
  pane: PaneState;
  share: number;
  /** The share a double click on the edge goes back to. */
  usual: number;
  onShare: (share: number) => void;
  onPane: (p: PaneState) => void;
  /** The new conversation of a `start` tab got its id. */
  onBegun: (tab: PaneTab & { kind: "start" }, id: string) => void;
  onAdd: () => void;
  onClose: () => void;
}) {
  const { t } = useLang();
  const { apps, appUrl } = useShell();
  const framing = useFraming();
  const root = useRef<HTMLElement>(null);
  const front = pane.tabs[pane.at] ?? pane.tabs[0];
  const [fresh, setFresh] = useState<Record<string, number>>({});
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  const [dragging, setDragging] = useState(false);
  /** Where the conversation in front puts its menu, the tab having its name already. */
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [head, setHead] = useState<HTMLElement | null>(null);
  useSecondLine(head);
  const key = front ? tabKey(front) : "";
  useEffect(() => {
    if (key) setSeen((s) => (s.has(key) ? s : new Set(s).add(key)));
  }, [key]);
  const published = usePageAt(front?.kind === "page" ? front.id : null);
  if (!front) return null;

  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    const sheet = root.current?.parentElement?.getBoundingClientRect();
    if (!sheet || e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    setDragging(true);
    const move = (m: PointerEvent) => onShare(clampShare((sheet.right - m.clientX) / sheet.width));
    const end = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("lostpointercapture", end);
      setDragging(false);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("lostpointercapture", end);
  };
  const app = front.kind === "app" ? apps.find((a) => a.id === front.id) : undefined;
  const url = front.kind === "page" ? published?.url : app && appUrl(app.id);
  return (
    <aside ref={root} className={`sh-pane${dragging ? " dragging" : ""}`} aria-label={t("shell.pane")} style={{ "--sh-share": `${share * 100}%` } as React.CSSProperties}>
      <div
        className="sh-pane-edge"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("shell.pane.resize")}
        aria-valuemin={PANE.min * 100}
        aria-valuemax={PANE.max * 100}
        aria-valuenow={Math.round(share * 100)}
        tabIndex={0}
        onPointerDown={drag}
        onDoubleClick={() => onShare(usual)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          onShare(clampShare(share + (e.key === "ArrowLeft" ? PANE.step : -PANE.step)));
        }}
      />
      <header ref={setHead} className="sh-pane-head">
        <div className="sh-tabs" role="tablist" aria-label={t("shell.pane")} onKeyDown={(e) => onTabKeys(e, (at) => onPane({ ...pane, at }))}>
          {pane.tabs.map((tab, i) => (
            <Tab key={tabKey(tab)} tab={tab} on={tab === front} onPick={() => onPane({ ...pane, at: i })} onClose={() => onPane(withoutTab(pane, i))} />
          ))}
        </div>
        <IconButton icon="plus" label={t("shell.pane.add")} onClick={onAdd} />
        <span className="sh-head-actions">
          <span ref={setSlot} className="sh-pane-slot" />
          {(front.kind === "page" || framing(app, url) === "frame") && <IconButton icon="refresh" label={t("shell.app.reload")} onClick={() => setFresh((f) => ({ ...f, [key]: (f[key] ?? 0) + 1 }))} />}
          {url && <IconButton icon="popout" label={t("shell.openTab")} href={url} />}
          <IconButton icon="close" label={t("shell.pane.close")} onClick={onClose} />
        </span>
      </header>
      {pane.tabs.filter((tab) => tab === front || seen.has(tabKey(tab))).map((tab) => (
        <div key={`${tabKey(tab)} ${fresh[tabKey(tab)] ?? 0}`} className="sh-pane-body" role="tabpanel" hidden={tab !== front}>
          {tab.kind === "app" ? <AppView id={tab.id} bare shown={tab === front} slot={tab === front ? slot : null} /> : tab.kind === "start" ? <NewTalk id={tab.id} onBegun={(id) => onBegun(tab, id)} /> : tab.kind === "component" ? <ComponentFrame id={tab.id} /> : tab.kind === "page" ? <PageView name={tab.id} slot={tab === front ? slot : null} /> : tab.kind === "talk" ? <Talk id={tab.id} compact slot={tab === front ? slot : null} /> : <CodeTab tab={tab} />}
        </div>
      ))}
    </aside>
  );
}

/** A new conversation with the agent of the app beside it. */
function NewTalk({ id, onBegun }: { id: string; onBegun: (id: string) => void }) {
  const { apps } = useShell();
  const app = apps.find((a) => a.id === id);
  if (!app) return null;
  const { agent, machine } = appAgent(app);
  return <Talk id={null} agent={agent} {...(machine ? { machine } : {})} about={id} onBegun={onBegun} compact />;
}

function Tab({ tab, on, onPick, onClose }: { tab: PaneTab; on: boolean; onPick: () => void; onClose: () => void }) {
  const { lang, t } = useLang();
  const { apps, agents, conversations } = useShell();
  const name = useTabName(tab);
  const app = tab.kind === "app" || tab.kind === "start" ? apps.find((a) => a.id === tab.id) : undefined;
  const talk: ConversationView | undefined = tab.kind === "talk" ? conversations.find((c) => c.id === tab.id) : undefined;
  return (
    <span className={`sh-tab${on ? " on" : ""}`}>
      <button type="button" role="tab" aria-selected={on} tabIndex={on ? 0 : -1} title={talk?.title || name} onClick={onPick}>
        {app && <EntryIcon entry={appEntry(app, lang)} />}
        {talk && <AgentMark icon={agentOf(agents, talk)?.avatar} name={talk.agent} size={18} />}
        <span dir="auto">{name}</span>
      </button>
      <IconButton icon="close" className="sh-tab-x" label={t("shell.pane.closeTab", { name })} onClick={onClose} />
    </span>
  );
}
