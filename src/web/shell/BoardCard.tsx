import { type CSSProperties, type MouseEvent, type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { markOfIcon } from "../../space/agents/builtin-marks.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { type DashboardItem, type RefKind, boardTitle, parseRef } from "../../space/dashboards/types.ts";
import { relTime } from "../format.ts";
import { Glyph } from "../Glyph.tsx";
import { localized, searchText, useLang } from "../i18n.ts";
import { Loading, Notice } from "../States.tsx";
import { useAppearance } from "../theme.ts";
import { Icon, Widget } from "../Tiles.tsx";
import AppFrame, { type NoFrame, SANDBOX } from "./AppFrame.tsx";
import { askPage } from "./app-front.ts";
import { placeOf } from "./app-links.ts";
import { reloadWidgets, updateWidget, useComponents, useWidgets } from "./board-data.ts";
import ComponentFrame, { TallComponent } from "./ComponentFrame.tsx";
import { drawnFor } from "./canvas-rules.ts";
import { type ShellApi, useShell } from "./context.ts";
import { AgentGlyph } from "./entries.tsx";
import { type Route, parseRoute } from "./route.ts";
import { useFraming } from "./client-frames.ts";
import { useClientWidgets, widgetLink } from "./client-widgets.ts";
import { isPackage } from "./shell-rules.ts";
import { talkTitle } from "./talk-title.ts";

/** One card of a dashboard: a widget, an app, a component, a conversation or another dashboard. */

/** What a ref names, as a list row or a card's head shows it. */
export type Thing = { ref: string; kind: RefKind; id: string; title: string; icon: ReactNode; find: string; widgetSize?: string };

const GridIcon = () => <Glyph name="dashboard" size={16} weight={1.3} />;

/** Everything a dashboard can show, in the order the lists give; `ready` once each list was read. */
export function useThings(): { things: Map<string, Thing>; ready: boolean } {
  const { lang } = useLang();
  const shell = useShell();
  const widgets = useWidgets();
  const components = useComponents();
  const things = new Map<string, Thing>();
  const put = (kind: RefKind, id: string, t: Omit<Thing, "ref" | "kind" | "id">) => things.set(`${kind}:${id}`, { ref: `${kind}:${id}`, kind, id, ...t });
  for (const w of widgets.data ?? []) put("widget", w.id, { title: localized(lang, w).title, icon: <Icon icon={w.icon} fallback="" />, find: `${searchText(w)} ${w.app}`, widgetSize: w.size });
  for (const c of components.data ?? []) put("component", c.id, { title: c.title, icon: <Glyph name="task" size={14} weight={1.4} />, find: c.title });
  for (const a of shell.apps) if (a.url && !a.hidden) put("app", a.id, { title: localized(lang, a).title, icon: <Icon icon={a.icon} fallback="" />, find: `${searchText(a)} ${a.name} ${a.peer ?? ""}` });
  for (const d of shell.dashboards) put("dashboard", d.id, { title: boardTitle(d, lang === "zh"), icon: <GridIcon />, find: `${boardTitle(d, true)} ${boardTitle(d, false)}` });
  for (const c of shell.conversations) if (!c.archived) put("conversation", c.id, { title: talkTitle(c), icon: <AgentIcon c={c} shell={shell} />, find: `${c.title} ${c.agent} ${c.machine ?? ""}` });
  return { things, ready: (widgets.data !== null || widgets.error !== null) && (components.data !== null || components.error !== null) };
}

const agentOf = (c: ConversationView, shell: ShellApi) => shell.agents.find((a) => a.id === (c.machine ? `${c.machine}/${c.agent}` : c.agent));
function AgentIcon({ c, shell }: { c: ConversationView; shell: ShellApi }) {
  const icon = agentOf(c, shell)?.avatar ?? "", mark = markOfIcon(icon);
  return mark ? <AgentGlyph name={mark} /> : <Icon icon={icon} fallback="" />;
}

/** Where a thing is opened: a page of the shell. */
export function routeOf(kind: RefKind, id: string): Route | null {
  if (kind === "app") return { at: "app", id };
  if (kind === "dashboard") return { at: "dashboard", id };
  if (kind === "conversation") return { at: "talk", id };
  return null;
}

/** Working, needs you, failed or unread, by shape and colour, with its word for a screen reader. */
function StateMark({ c }: { c: ConversationView }) {
  const { t } = useLang();
  const state = c.state === "idle" ? (c.unread ? "done" : null) : c.state === "failed" && !c.unread ? null : c.state;
  return state && <span className={`bd-mark ${state}`} role="img" aria-label={t(`board.state.${state}`)} title={t(`board.state.${state}`)} />;
}

export function CardHead({ thing, onOpen }: { thing: Thing; onOpen?: () => void }) {
  return (
    <div className="bd-head">
      <span className="bd-ico" data-kind={thing.kind}>{thing.icon}</span>
      {onOpen ? (
        <button type="button" className="bd-title" onClick={onOpen}>
          {thing.title}
        </button>
      ) : (
        <span className="bd-title">{thing.title}</span>
      )}
    </div>
  );
}

export default function BoardCard({ item, cell, thing, ready, flow, live, onLive }: {
  item: Pick<DashboardItem, "ref" | "w" | "h">;
  /** The size of a cell, when it is not the usual. */
  cell?: { w: number; h: number } | undefined;
  thing: Thing | undefined;
  /** The lists were read, so a thing that is not there is away. */
  ready: boolean;
  /** One column: a widget or component is as tall as its content. */
  flow?: boolean;
  /** This whole app runs in its frame; else its icon with Open. */
  live?: boolean;
  onLive?: () => void;
}) {
  const { t, lang } = useLang();
  const shell = useShell();
  const ref = parseRef(item.ref);
  if (!thing || !ref) {
    return ready ? (
      <div className="bd-sheet bd-away">
        <span className="bd-away-name">{ref?.id ?? item.ref}</span>
        <Notice>{t("board.away", { kind: ref ? t(`board.kind.${ref.kind}`) : "" })}</Notice>
      </div>
    ) : (
      <div className="bd-sheet">
        <Loading small />
      </div>
    );
  }
  const route = routeOf(ref.kind, ref.id);
  const open = route ? () => shell.go(route) : undefined;
  switch (ref.kind) {
    case "widget":
      return <WidgetCard id={ref.id} {...(flow ? {} : drawnFor(item.w, item.h, cell))} />;
    case "component":
      return (
        <div className="bd-sheet bd-made">
          <CardHead thing={thing} />
          {flow ? <TallComponent id={ref.id} /> : <ComponentFrame id={ref.id} />}
        </div>
      );
    case "conversation": {
      const c = shell.conversations.find((x) => x.id === ref.id)!;
      const agent = agentOf(c, shell);
      return (
        <button type="button" className="bd-sheet bd-talk" onClick={open}>
          <span className="bd-head">
            <span className="bd-ico" data-kind="conversation">{thing.icon}</span>
            <span className="bd-title">{agent ? localized(lang, agent).title : c.agent}</span>
            <StateMark c={c} />
          </span>
          <span className="bd-talk-title" dir="auto" title={c.title}>{thing.title}</span>
          <span className="bd-quiet">{[c.machine, relTime(c.lastActiveAt, lang)].filter(Boolean).join(" · ")}</span>
        </button>
      );
    }
    default:
      if (ref.kind === "app" && (item.w > 1 || item.h > 1)) return <AppCard thing={thing} live={!!live} onLive={onLive} onOpen={open} />;
      // An app's icon and a link to a dashboard look alike.
      return (
        <button type="button" className="bd-tile" title={thing.title} onClick={open}>
          <span className="bd-tile-ico" data-kind={ref.kind}>{thing.icon}</span>
          <span className="bd-tile-name">{thing.title}</span>
        </button>
      );
  }
}

/** In a phone's app that has widgets: the way to put this one on the Home Screen. The app takes the link; nothing else here opens it. `words`: with its name beside the picture. */
export function ToPhone({ id, words }: { id: string; words?: boolean }) {
  const { t } = useLang();
  return (
    <a className={words ? "btn2 sm bd-phone-line" : "icon-btn bd-phone"} href={widgetLink(id)} {...(words ? {} : { "aria-label": t("board.toPhone"), title: t("board.toPhone") })}>
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 6.4V3.2C12 2.3 11.4 1.6 10.4 1.6H5.6C4.6 1.6 4 2.3 4 3.2V12.8C4 13.7 4.6 14.4 5.6 14.4H8" />
        <path d="M12 9.4V14.4M9.5 11.9H14.5" />
      </svg>
      {words && t("board.toPhone")}
    </a>
  );
}

/** The least a widget is made smaller for what it has to say, before its end is cut. */
const LEAST_FIT = 0.7;

/**
 * A widget as the panel draws it, `scale` times as large and a little less when its content is taller than the card.
 * `size` undefined: as tall as its content. A link on it to an app of the Space opens that app here, at the link's page:
 * as the page, or `beside` the conversation the card stands in, unless it is the page that conversation is beside.
 */
export function WidgetCard({ id, size, scale = 1, beside }: { id: string; size?: string; scale?: number; beside?: boolean }) {
  const { route, apps, appUrl, go, openTab, conversations } = useShell();
  const framing = useFraming();
  const { scheme } = useAppearance();
  const w = useWidgets().data?.find((x) => x.id === id);
  // What waits for the person is not left to the widgets' five minutes.
  const asks = w?.app === "space" ? conversations.flatMap((c) => (c.state === "needs-you" ? [`${c.id} ${c.ask?.id ?? ""}`] : [])).join("\n") : "";
  const asked = useRef(asks);
  useEffect(() => {
    if (asked.current !== asks) reloadWidgets();
    asked.current = asks;
  }, [asks]);
  // In a conversation it stands under the card, in words (ShowCard.tsx).
  const toPhone = useClientWidgets() && !beside && w?.kind === "items";
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !size) return;
    const fit = () => {
      const card = el.firstElementChild;
      el.style.setProperty("--fit", "1");
      // Its blocks cut what is too tall for them, a list makes the widget itself scroll.
      const cut = Math.max(0, ...[card, card?.querySelector(".wb")].map((x) => (x ? x.scrollHeight - x.clientHeight : 0)));
      if (card && cut > 1) el.style.setProperty("--fit", String(Math.max(LEAST_FIT, card.clientHeight / (card.clientHeight + cut))));
    };
    fit();
    const seen = new ResizeObserver(fit);
    seen.observe(el);
    return () => seen.disconnect();
  }, [w, size, scale]);
  if (!w) return null;
  const app = w.peer ? `${w.peer}/${w.app}` : w.app;
  const intercept = (e: MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!link) return;
    // A page of the shell's own.
    const own = w.app === "space" ? parseRoute((link.getAttribute("href") ?? "").replace(/^\//, "")) : null;
    if (own) {
      e.preventDefault();
      // An app opens beside the conversation here as well, as from any other card.
      if (beside && own.at === "app" && !(route.at === "app" && route.id === own.id)) return openTab({ kind: "app", id: own.id });
      return go(own);
    }
    // The title and More are the card's own app, wherever its manifest links them.
    const head = link.matches(".widget-title, .widget-more");
    const to = placeOf(link.getAttribute("href") ?? "", apps, app) ?? (head ? { id: app } : null);
    const there = to && apps.find((a) => a.id === to.id);
    // An app this page cannot frame would only offer the tab that the link opens by itself.
    if (!there || (!head && framing(there, appUrl(there.id)) === "tab")) return;
    e.preventDefault();
    if (to.page) askPage(to.id, to.page);
    if (beside && !(route.at === "app" && route.id === to.id)) openTab({ kind: "app", id: to.id });
    else go({ at: "app", id: to.id });
  };
  return (
    <div ref={box} className={`bd-widget${size ? " sized" : ""}${toPhone ? " to-phone" : ""}`} style={{ "--scale": scale } as CSSProperties} onClickCapture={intercept}>
      <Widget w={w} theme={scheme} onUpdate={updateWidget} {...(size ? { frame: { style: {}, sizeClass: size } } : {})} />
      {toPhone && <ToPhone id={id} />}
    </div>
  );
}

/** A whole app: its live frame, or its icon with Open; a tab where it cannot be framed. */
function AppCard({ thing, live, onLive, onOpen }: { thing: Thing; live: boolean; onLive?: () => void; onOpen?: () => void }) {
  const { t } = useLang();
  const { apps, appUrl } = useShell();
  const url = appUrl(thing.id);
  const app = apps.find((a) => a.id === thing.id);
  const how = useFraming()(app, url), framed = how === "frame";
  // The address stays as it first was: another accent or a nearer road must not reload what the person is doing.
  const first = useRef(url);
  /** The icon with one button: run it here, try again (`no`), or a tab. */
  const still = (no?: NoFrame) => (
    <div className="bd-still">
      <span className="bd-tile-ico" data-kind="app">{thing.icon}</span>
      {framed && !no?.blocked ? (
        <>
          {no && <span className="bd-quiet">{t("shell.app.notNow", { name: thing.title })}</span>}
          <button type="button" className="btn2 sm" onClick={no ? no.again : onLive}>
            {t(no ? "shell.app.reload" : "board.open")}
          </button>
        </>
      ) : (
        <>
          <span className="bd-quiet">{how === "signIn" ? t("shell.app.signIn", { name: thing.title }) : t("board.noFrame")}</span>
          <a className="btn2 sm" href={url} target="_blank" rel="noopener noreferrer">
            {t(how === "signIn" ? "shell.app.signInGo" : "board.openTab")}
          </a>
        </>
      )}
    </div>
  );
  return (
    <div className="bd-sheet bd-app">
      <CardHead thing={thing} onOpen={onOpen} />
      {app && framed && live && first.current && isPackage(first.current) ? (
        <AppFrame url={first.current} title={thing.title} stale={app.stale === true} fallback={still} />
      ) : framed && live ? (
        <iframe title={thing.title} src={first.current} sandbox={SANDBOX} allow="clipboard-write; fullscreen" loading="lazy" />
      ) : (
        still()
      )}
    </div>
  );
}
