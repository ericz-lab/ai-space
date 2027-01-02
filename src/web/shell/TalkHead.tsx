import { useState } from "react";
import { createPortal } from "react-dom";
import type { ConversationPatch, ConversationView } from "../../space/conversations/types.ts";
import type { AgentInfo } from "../api.ts";
import type { ChatJob } from "../../space/agents/steps.ts";
import { copyText } from "../copy-text.ts";
import { JobsBadge } from "../ChatToolRow.tsx";
import { Glyph } from "../Glyph.tsx";
import { localized, useLang } from "../i18n.ts";
import { imeKey } from "../ime-keys.ts";
import { appOfTalk } from "./app-front.ts";
import { useShell } from "./context.ts";
import { routeHash } from "./route.ts";
import { talkTitle } from "./talk-title.ts";
import { AgentMark, AppMark } from "./TalkBlocks.tsx";
import { TalkMenu, type TalkMenuItem } from "./TalkMenu.tsx";

/**
 * The title, its menu, and what the conversation has beside it (docs/unified-shell.md#the-shell). In
 * the right pane (`compact`) the tab is the title, so only the menu and what goes with it is drawn,
 * into the pane's head (`slot`).
 */
export default function TalkHead({ view, agent, compact, slot, jobs, onPatch, onFork }: {
  view: ConversationView;
  agent: AgentInfo | undefined;
  compact: boolean;
  slot: HTMLElement | null;
  jobs: ChatJob[];
  onPatch: (patch: ConversationPatch) => void;
  /** Absent: nothing to copy yet. */
  onFork?: () => void;
}) {
  const { t, lang } = useLang();
  const shell = useShell();
  const [name, setName] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const title = talkTitle(view) || t("talk.untitled");
  const who = agent ? localized(lang, agent).title : view.agent;
  const link = `${location.origin}${location.pathname}${routeHash({ at: "talk", id: view.id })}`;
  const app = appOfTalk(shell.apps, view);
  // The app that started it, and what it is about when that is not its title.
  const origin = view.from && shell.apps.find((a) => a.name === view.from?.app && (a.peer ?? null) === view.machine);
  const originName = origin ? localized(lang, origin).title : view.from?.app;
  const about = view.from && [originName, view.from.title === talkTitle(view) ? "" : view.from.title].filter(Boolean).join(" · ");
  const back = () => origin && shell.go({ at: "app", id: origin.id });
  const code = view.source === "develop" && !view.machine ? view.ref : null;
  const save = () => {
    const next = name?.trim();
    setName(null);
    if (next && next !== talkTitle(view)) onPatch({ title: next });
  };
  const items: TalkMenuItem[] = [
    ...(compact && origin && !(shell.route.at === "app" && shell.route.id === origin.id) ? [{ key: "from", label: t("talk.openApp", { name: originName ?? "" }), onPick: back }] : []),
    { key: "rename", label: t("talk.rename"), onPick: () => setName(talkTitle(view)) },
    { key: "pin", label: t(view.pinned ? "talk.unpin" : "talk.pin"), onPick: () => onPatch({ pinned: !view.pinned }) },
    ...(onFork ? [{ key: "fork", label: t("talk.fork"), onPick: onFork }] : []),
    { key: "archive", label: t(view.archived ? "talk.unarchive" : "talk.archive"), onPick: () => onPatch({ archived: !view.archived }) },
    compact ? { key: "main", label: t("talk.openMain"), apart: true, onPick: () => (shell.showAlone ? shell.showAlone(view.id) : shell.go({ at: "talk", id: view.id })) } : { key: "beside", label: t("talk.asTab"), apart: true, onPick: () => shell.openTab({ kind: "talk", id: view.id }) },
    { key: "link", label: t(copied ? "talk.copied" : "talk.copyLink"), onPick: () => void copyText(link).then((ok) => ok && (setCopied(true), setTimeout(() => setCopied(false), 2000))) },
    ...(view.source === "develop" && !view.machine ? [{ key: "develop", label: t("talk.openDevelop"), onPick: () => shell.go({ at: "tool" as const, name: "develop" as const, ...(view.ref !== null ? { ref: String(view.ref) } : {}) }) }] : []),
    ...(view.source === "topic" && !view.machine ? [{ key: "orders", label: t("talk.openOrders"), onPick: () => shell.go({ at: "tool" as const, name: "orders" as const, ...(view.ref !== null ? { ref: String(view.ref) } : {}) }) }] : []),
  ];
  const menu = { label: t("talk.menu", { title }), items };
  const from = `${who} · ${view.machine ?? t("talk.thisMachine")}`;
  const field = name !== null && (
    <input className="tk-rename" dir="auto" aria-label={t("talk.name")} value={name} maxLength={200} autoFocus onFocus={(e) => e.target.select()} onChange={(e) => setName(e.target.value)} onBlur={save} onKeyDown={(e) => {
      if (imeKey(e)) return;
      if (e.key === "Enter") save();
      if (e.key === "Escape") (e.stopPropagation(), setName(null));
    }} />
  );
  const rest = (
    <>
      {view.archived && <span className="tk-badge">{t("talk.archived")}</span>}
      <span className="tk-head-end">
        <JobsBadge jobs={jobs} />
        {code !== null && (
          <TalkMenu
            label={t("talk.beside")}
            buttonClass="tk-icon tk-beside"
            align="end"
            button={<Glyph name="side" size={16} />}
            items={(["changes", "files", "terminal", "preview"] as const).map((kind) => ({ key: kind, label: t(`talk.${kind}`), onPick: () => shell.openTab({ kind, session: code }) }))}
          />
        )}
        {app && !compact && (
          <button type="button" className="tk-appbtn" aria-label={t("talk.openApp", { name: localized(lang, app).title })} title={t("talk.openApp", { name: localized(lang, app).title })} onClick={() => shell.openTab({ kind: "app", id: app.id })}>
            <AppMark app={app} size={24} />
          </button>
        )}
        {compact && <TalkMenu {...menu} buttonClass="tk-icon" align="end" button={<Glyph name="more" size={16} weight={1.6} />} foot={<>{view.title}<br />{about && <>{t("talk.from", { from: about })}<br /></>}{from}</>} />}
      </span>
    </>
  );
  if (compact) {
    return (
      <>
        {field && <header className="tk-head">{field}</header>}
        {slot && createPortal(<span className="tk tk-paneacts">{rest}</span>, slot)}
      </>
    );
  }
  return (
    <header className="tk-head">
      <AgentMark icon={agent?.avatar} name={who} size={24} />
      {field || <TalkMenu {...menu} className="tk-titlewrap" buttonClass="tk-title" button={<><h1 dir="auto" title={view.title}>{title}</h1><Glyph name="chevron" size={12} weight={1.4} /></>} foot={from} />}
      {about && (origin ? <button type="button" className="tk-origin" title={t("talk.openApp", { name: originName ?? "" })} onClick={back}>{t("talk.from", { from: about })}</button> : <span className="tk-origin">{t("talk.from", { from: about })}</span>)}
      {rest}
    </header>
  );
}
