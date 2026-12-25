import { useState } from "react";
import { createPortal } from "react-dom";
import type { ConversationPatch, ConversationView } from "../../space/conversations/types.ts";
import type { AgentInfo, ModelChoice } from "../api.ts";
import type { ChatJob } from "../chat-steps.ts";
import { copyText } from "../clipboard.ts";
import { JobsBadge } from "../ChatToolRow.tsx";
import type { TurnSettings } from "../develop/develop-api.ts";
import { Glyph } from "../Glyph.tsx";
import { localized, useLang } from "../i18n.ts";
import { reasonKey } from "../model-choices.tsx";
import { EFFORTS, EFFORT_KEY } from "../run-options.ts";
import { useShell } from "./context.ts";
import { routeHash } from "./route.ts";
import { talkTitle } from "./talk-title.ts";
import { AgentMark, AppMark } from "./TalkBlocks.tsx";
import { TalkMenu, type TalkMenuItem } from "./TalkMenu.tsx";

type T = ReturnType<typeof useLang>["t"];

/**
 * The models a next message may use. A conversation stays on the kind of model it began with
 * (`locked`): the others are shown with why.
 */
export function modelItems(models: ModelChoice[], picked: string | null, fallback: string, locked: string | null, t: T, onPick: (model: string | null) => void): TalkMenuItem[] {
  const other = (runtime: string) => !!locked && runtime !== locked;
  return [
    { key: "", label: t("talk.default"), hint: fallback, selected: !picked, disabled: other(fallback.split("/")[0]!), onPick: () => onPick(null) },
    ...models.map((m) => ({
      key: m.value,
      label: m.model,
      hint: m.unavailable ? t(reasonKey(m.unavailable)) : m.runtime,
      selected: m.value === picked,
      disabled: !!m.unavailable || other(m.runtime),
      onPick: () => onPick(m.value),
    })),
  ];
}
export const effortItems = (picked: string | null, t: T, onPick: (effort: string | null) => void): TalkMenuItem[] => [
  { key: "", label: t("talk.default"), selected: !picked, onPick: () => onPick(null) },
  ...EFFORTS.map((e) => ({ key: e, label: t(EFFORT_KEY[e]!), selected: picked === e, onPick: () => onPick(e) })),
];

/**
 * The title, its menu, and what the conversation has beside it (docs/unified-shell.md#the-shell). In
 * the right pane (`compact`) the tab is the title, so only the menu and what goes with it is drawn,
 * into the pane's head (`slot`).
 */
export default function TalkHead({ view, agent, compact, slot, settings, onSettings, session, jobs, onPatch, onFork, menuAt, onMenuAt }: {
  view: ConversationView;
  agent: AgentInfo | undefined;
  compact: boolean;
  slot: HTMLElement | null;
  settings: TurnSettings;
  onSettings: (patch: { model?: string | null; effort?: string | null }) => void;
  /** What the session runs on, once read. */
  session: { runtime?: string | null; model?: string | null } | null;
  jobs: ChatJob[];
  onPatch: (patch: ConversationPatch) => void;
  /** Absent: nothing to copy yet. */
  onFork?: () => void;
  menuAt: string | null;
  onMenuAt: (at: string | null) => void;
}) {
  const { t, lang } = useLang();
  const shell = useShell();
  const [name, setName] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const title = talkTitle(view) || t("talk.untitled");
  const who = agent ? localized(lang, agent).title : view.agent;
  const link = `${location.origin}${location.pathname}${routeHash({ at: "talk", id: view.id })}`;
  const app = view.app ? shell.apps.find((a) => a.name === view.app && (a.peer ?? null) === view.machine) : undefined;
  const code = view.source === "develop" && !view.machine ? view.ref : null;
  const save = () => {
    const next = name?.trim();
    setName(null);
    if (next && next !== talkTitle(view)) onPatch({ title: next });
  };
  const fallback = agent?.runtime ?? "";
  // The model the session runs on when the person picked none, among those offered.
  const running = session?.model ? (agent?.modelOptions?.find((o) => o.runtime === session.runtime && o.model === session.model)?.value ?? null) : null;
  const model = settings.model ?? running;
  const locked = view.sid ? (session?.runtime ?? (model ? model.split("/")[0]! : null)) : null;
  const items: TalkMenuItem[] = [
    { key: "rename", label: t("talk.rename"), onPick: () => setName(talkTitle(view)) },
    { key: "pin", label: t(view.pinned ? "talk.unpin" : "talk.pin"), onPick: () => onPatch({ pinned: !view.pinned }) },
    ...(onFork ? [{ key: "fork", label: t("talk.fork"), onPick: onFork }] : []),
    { key: "archive", label: t(view.archived ? "talk.unarchive" : "talk.archive"), onPick: () => onPatch({ archived: !view.archived }) },
    { key: "model", label: t("talk.model"), hint: agent?.modelOptions?.find((o) => o.value === model)?.model ?? model ?? t("talk.default"), apart: true, disabled: !agent?.modelOptions?.length, sub: { items: modelItems(agent?.modelOptions ?? [], model, fallback, locked, t, (m) => onSettings({ model: m })), foot: t("talk.nextTurn") } },
    { key: "effort", label: t("talk.effort"), hint: settings.effort ? t(EFFORT_KEY[settings.effort] ?? "talk.default") : t("talk.default"), sub: { items: effortItems(settings.effort, t, (effort) => onSettings({ effort })) } },
    compact ? { key: "main", label: t("talk.openMain"), apart: true, onPick: () => shell.go({ at: "talk", id: view.id }) } : { key: "beside", label: t("talk.asTab"), apart: true, onPick: () => shell.openTab({ kind: "talk", id: view.id }) },
    { key: "link", label: t(copied ? "talk.copied" : "talk.copyLink"), onPick: () => void copyText(link).then((ok) => ok && (setCopied(true), setTimeout(() => setCopied(false), 2000))) },
    ...(view.source === "develop" && !view.machine ? [{ key: "develop", label: t("talk.openDevelop"), onPick: () => shell.go({ at: "tool" as const, name: "develop" as const, ...(view.ref !== null ? { ref: String(view.ref) } : {}) }) }] : []),
    ...(view.source === "topic" && !view.machine ? [{ key: "orders", label: t("talk.openOrders"), onPick: () => shell.go({ at: "tool" as const, name: "orders" as const, ...(view.ref !== null ? { ref: String(view.ref) } : {}) }) }] : []),
  ];
  const menu = { label: t("talk.menu", { title }), items, at: menuAt, onAt: onMenuAt };
  const from = `${who} · ${view.machine ?? t("talk.thisMachine")}`;
  const field = name !== null && (
    <input className="tk-rename" aria-label={t("talk.name")} value={name} maxLength={200} autoFocus onFocus={(e) => e.target.select()} onChange={(e) => setName(e.target.value)} onBlur={save} onKeyDown={(e) => {
      if (e.nativeEvent.isComposing) return;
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
        {compact && <TalkMenu {...menu} buttonClass="tk-icon" align="end" button={<Glyph name="more" size={16} weight={1.6} />} foot={<>{view.title}<br />{from}</>} />}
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
      {field || <TalkMenu {...menu} className="tk-titlewrap" buttonClass="tk-title" button={<><h1 title={view.title}>{title}</h1><Glyph name="chevron" size={12} weight={1.4} /></>} foot={from} />}
      {rest}
    </header>
  );
}
