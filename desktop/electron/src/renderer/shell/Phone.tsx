/**
 * The client on a Linux phone (docs/electron-desktop.md#on-a-linux-phone). The bar's work is in two places:
 *
 * - `PhoneSheet`, up from the lower edge: the saved Spaces, the open tabs, what the page in front can be asked
 *   (Back, Forward, Reload, the browser, Close), the downloads, the client's settings. The Space's own page opens it
 *   from its drawer's foot (`aispace://spaces`), as in the iPhone and Android clients.
 * - `PhoneHead`, one line, only while no page of the shell draws its own head: an app's tab, a sign-in,
 *   a Space that loads or is out of reach, an older Space.
 */
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { hostOf } from "../../core/url.ts";
import type { Key } from "../../shared/i18n.ts";
import type { TabCommand } from "../../shared/ipc.ts";
import type { ClientState, SpaceStatus, TabView } from "../../shared/state.ts";
import { barTint } from "../../shared/tint.ts";
import { UPDATE_LOADING, type UpdateView } from "../../shared/update.ts";
import { space, spaceImage, useShell } from "./bridge.ts";
import { DownloadRows, IconDownload, useDownloads } from "./Downloads.tsx";
import { downloadsSummary } from "../../shared/downloads.ts";
import { useFrozenTab } from "./frozen-tab.ts";
import { IconBack, IconBrowser, IconCheck, IconChevron, IconClose, IconForward, IconMore, IconReload, IconSettings, IconSpaces } from "./icons.tsx";
import { updateAction, updateLine } from "./UpdatePrefs.tsx";
import "./phone.css";

export const STATUS_CLASS: Record<SpaceStatus["kind"], string> = { ready: "ok", connecting: "wait", signin: "warn", unpaired: "bad", unreachable: "bad", incompatible: "bad" };
export const STATUS_WORD: Record<SpaceStatus["kind"], Key> = { ready: "statusConnected", connecting: "statusConnecting", signin: "statusSignedOut", unpaired: "unpairedState", unreachable: "statusUnreachable", incompatible: "statusIncompatible" };

export const shownTab = (s: ClientState): TabView | undefined => (s.route.startsWith("/app/") ? s.tabs.find((x) => x.id === decodeURIComponent(s.route.slice(5))) : undefined);

const show = (open: boolean) => void space.invoke("sheet.show", open);
const home = () => void space.invoke("nav.go", "/");

export function PhoneHead() {
  const { s, w } = useShell();
  const conn = s.connections.find((c) => c.id === s.selected);
  // The first launch has one thing to do, and its own ways back.
  if (!conn) return s.route.startsWith("/settings") ? <Head title={w.t("clientSettingsPhone")} /> : null;
  const tab = shownTab(s);
  if (tab) return <Head title={tab.title} more tab={tab} />;
  if (s.route.startsWith("/settings")) return <Head title={w.t("clientSettingsPhone")} more />;
  const kind = s.status[conn.id]?.kind ?? "connecting";
  // The shell's page comes over this line and has a head of its own; until it said so it is not made lower for it.
  const under = s.route === "/" && s.fronts[conn.id] !== "classic" && (kind === "ready" || kind === "connecting") && (!s.shell || (s.shell.loading && !s.shell.problem));
  return (
    <header className={`dk-phone-head${under ? " under" : ""}`}>
      <button className="dk-phone-space" onClick={() => show(true)} aria-haspopup="dialog">
        <i className={`dk-dot ${STATUS_CLASS[kind]}`} aria-label={w.t(STATUS_WORD[kind])} />
        <span>{conn.name}</span>
        <IconChevron />
      </button>
    </header>
  );
}

function Head({ title, more, tab }: { title: string; more?: boolean; tab?: TabView }) {
  const { s, w } = useShell();
  const tint = tab && barTint(s.onScreen ? `/app/${encodeURIComponent(s.onScreen)}` : s.route, s.tabs);
  return (
    <header className="dk-phone-head" data-tint={tint?.tone} style={tint ? ({ "--dk-tint": tint.color } as CSSProperties) : undefined}>
      <button className="dk-phone-key" onClick={home} aria-label={w.t("backToSpace")}>
        <IconBack />
      </button>
      <b>{title}</b>
      {more && (
        <button className="dk-phone-key" onClick={() => show(true)} aria-label={w.t("phoneMore")} aria-haspopup="dialog">
          <IconMore />
        </button>
      )}
    </header>
  );
}

export function PhoneSheet() {
  const { s } = useShell();
  // It leaves before what is under it changes: the page is a picture until the sheet has gone.
  const over = useFrozenTab(s.sheet);
  return s.sheet ? <Sheet up={over} /> : null;
}

function Sheet({ up }: { up: boolean }) {
  const { s, w } = useShell();
  const downloads = useDownloads();
  const [list, setList] = useState(false);
  const tab = shownTab(s);
  const card = useRef<HTMLDivElement>(null);
  const close = () => show(false);
  useEffect(() => {
    if (up) card.current?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [up]);
  const go = (what: () => unknown) => () => {
    close();
    what();
  };
  const command = (c: TabCommand) => go(() => tab && space.invoke("tabs.command", tab.id, c));
  const sum = downloadsSummary(downloads.items);
  const update = (s.features.update as UpdateView | undefined) ?? UPDATE_LOADING;
  const act = update.state.kind === "ready" || update.state.kind === "available" ? updateAction(update.state) : null;
  return (
    <div className={`dk-sheet${up ? " up" : ""}`} onClick={(e) => e.target === e.currentTarget && close()}>
      <div ref={card} className="dk-sheet-card" role="dialog" aria-modal="true" aria-label={w.t(list ? "downloadsTitle" : "phoneSheet")} tabIndex={-1}>
        {list ? (
          <>
            <div className="dk-sheet-head">
              <button className="dk-phone-key" onClick={() => setList(false)} aria-label={w.t("back")}>
                <IconBack />
              </button>
              <b>{w.t("downloadsTitle")}</b>
              <button className="dk-dl-link" onClick={() => void space.invoke("downloads.folder")}>
                {w.t("downloadsOpenFolder")}
              </button>
            </div>
            <DownloadRows items={downloads.items} />
          </>
        ) : (
          <>
            {tab && (
              <div className="dk-sheet-keys" role="group" aria-label={tab.title}>
                <KeyButton icon={<IconBack />} label={w.t("back")} off={!tab.canGoBack} run={command("back")} />
                <KeyButton icon={<IconForward />} label={w.t("forward")} off={!tab.canGoForward} run={command("forward")} />
                <KeyButton icon={<IconReload />} label={w.t("reload")} run={command("reload")} />
                <KeyButton icon={<IconBrowser />} label={w.t("phoneBrowser")} run={command("browser")} />
                <KeyButton icon={<IconClose size={16} />} label={w.t("closeTab")} run={command("close")} />
              </div>
            )}
            {s.tabs.length > 0 && (
              <section aria-label={w.t("openTabs")}>
                <h2>{w.t("openTabs")}</h2>
                {s.tabs.map((x) => (
                  <div key={x.id} className="dk-sheet-row" aria-current={x === tab ? "page" : undefined}>
                    <button className="dk-sheet-main" onClick={go(() => space.invoke("tabs.select", x.id))}>
                      <TabIcon tab={x} />
                      <span>{x.title}</span>
                    </button>
                    <button className="dk-phone-key" onClick={() => void space.invoke("tabs.command", x.id, "close")} aria-label={`${w.t("closeTab")} ${x.title}`}>
                      <IconClose size={14} />
                    </button>
                  </div>
                ))}
              </section>
            )}
            <section aria-label={w.t("phoneSpaces")}>
              <h2>{w.t("phoneSpaces")}</h2>
              {s.connections.map((c) => {
                const kind = s.status[c.id]?.kind ?? "connecting", on = c.id === s.selected;
                return (
                  <Row key={c.id} icon={<i className={`dk-dot ${STATUS_CLASS[kind]}`} />} title={c.name} note={kind === "ready" ? hostOf(c.url) : w.t(STATUS_WORD[kind])} {...(on ? { mark: <IconCheck /> } : {})} on={on} run={go(() => space.invoke("space.select", c.id))} />
                );
              })}
              <Row icon={<IconSpaces />} title={w.t("editSpaces")} run={go(() => space.invoke("nav.go", "/settings/connections"))} />
            </section>
            <section>
              {downloads.items.length > 0 && <Row icon={<IconDownload />} title={w.t("downloadsTitle")} note={sum.running ? w.t("downloadsRunning", { n: sum.running }) : String(downloads.items.length)} run={() => setList(true)} />}
              {act && <Row icon={<IconReload />} title={w.t(act.label)} note={updateLine(w.t, update.state)} run={go(() => space.invoke(act.channel))} />}
              {!tab && <Row icon={<IconReload />} title={w.t("reload")} run={go(() => space.invoke("space.reload"))} />}
              <Row icon={<IconSettings />} title={w.t("phoneSettings")} note={`${s.brand} ${s.version}`} run={go(() => space.invoke("nav.go", "/settings"))} />
            </section>
          </>
        )}
      </div>
    </div>
  );
}

function Row({ icon, title, note, mark, on, run }: { icon: ReactNode; title: string; note?: string; mark?: ReactNode; on?: boolean; run: () => void }) {
  return (
    <button className="dk-sheet-row dk-sheet-main" onClick={run} aria-current={on || undefined}>
      <span className="dk-sheet-icon">{icon}</span>
      <span>{title}</span>
      {note && <small>{note}</small>}
      {mark}
    </button>
  );
}

function KeyButton({ icon, label, off, run }: { icon: ReactNode; label: string; off?: boolean; run: () => void }) {
  return (
    <button onClick={run} disabled={off}>
      {icon}
      <span>{label}</span>
    </button>
  );
}

export function TabIcon({ tab }: { tab: TabView }) {
  const { s } = useShell();
  const conn = s.connections.find((c) => c.id === s.selected);
  const icon = conn && spaceImage(conn.id, conn.url, tab.icon);
  const own = tab.icon && !/^(\/|\.|https?:)/i.test(tab.icon) ? tab.icon : undefined;
  return icon ? <img src={icon} alt="" /> : <i className={`dk-tab-glyph${own ? " emoji" : ""}`}>{own ?? tab.title.slice(0, 1).toUpperCase()}</i>;
}
