import { useEffect, useRef, useState } from "react";
import type { ConversationView } from "../../space/conversations/types.ts";
import { groupAgents, preferredMachine, rememberMachine } from "../agent-groups.ts";
import { type AgentInfo, getJson, sendJson } from "../api.ts";
import type { AssistantOptionsAnswer } from "../assistant-choice.ts";
import { DEVELOPER, type Permission, type ProjectView, type Turn, createSession, patchSession } from "../develop/develop-api.ts";
import type { PlainBar } from "../develop/DevelopComposer.tsx";
import { DirectoryPicker } from "../develop/DevelopSidebar.tsx";
import { browserZone } from "../format.ts";
import { Glyph } from "../Glyph.tsx";
import { type Key, localized, useLang } from "../i18n.ts";
import { EFFORT_KEY } from "../run-options.ts";
import { useShell } from "./context.ts";
import { useInterface } from "./interface-data.ts";
import Parts from "./Parts.tsx";
import { AgentMark } from "./TalkBlocks.tsx";
import TalkComposer from "./TalkComposer.tsx";
import { effortItems, modelItems } from "./TalkHead.tsx";
import { TalkMenu, type TalkMenuItem } from "./TalkMenu.tsx";
import { useAgent, useLevel } from "./talk-live.ts";
import { STAND_IN, type Choice, primeStart, reachOf, setFresh, startOn, started, usePrime, writeChoice } from "./talk-state.ts";
import { talkTitle } from "./talk-title.ts";

const ASSISTANT = "space/assistant";
/** Agents a person does not begin with: they answer from a page of their own. */
const BEHIND = new Set([DEVELOPER, "space/ui-fixer", "space/page-editor"]);

/**
 * A new conversation: the question, the box, and one line of beginnings. The first message makes the
 * conversation and gives it its address; the answer goes on streaming there.
 */
export default function Start({ agent, machine, onStandIn }: {
  agent?: string;
  machine?: string;
  /** The Space named no conversation for the first message: show it under this key meanwhile. */
  onStandIn: (key: string) => void;
}) {
  const { t, lang } = useLang();
  const shell = useShell();
  const { title, shortcuts } = useInterface().now.layout;
  const prime = usePrime();
  const [who, setWho] = useState({ agent: agent ?? ASSISTANT, machine: machine ?? null });
  useEffect(() => setWho({ agent: agent ?? ASSISTANT, machine: machine ?? null }), [agent, machine]);
  const [project, setProject] = useState<ProjectView | null>(null);
  const [picking, setPicking] = useState(false);
  const [menuAt, setMenuAt] = useState<string | null>(null);
  const [prefill, setPrefill] = useState<PlainBar["prefill"]>(null);
  const [choice, setChoice] = useState<Choice>({});
  const [saveError, setSaveError] = useState("");
  // A copy is of the conversation with whom the address names; "New" pressed meanwhile is a new one.
  const forkOf = prime?.forkOf && prime.forkOf.agent === agent && prime.forkOf.machine === (machine ?? null) ? prime.forkOf : null;
  // What was brought is for this visit.
  useEffect(() => () => primeStart(null), []);
  const answering = project ? { agent: DEVELOPER, machine: null } : who;
  const info = useAgent(shell.agents, answering);
  const level = useLevel(answering.agent, project?.id ?? null, answering.machine);
  const settings = { model: choice.model ?? null, permission: choice.permission ?? level, effort: choice.effort ?? null };

  // The Space keeps the model picked for each agent (docs/assistant.md#choices-and-options).
  const wanted = useRef("");
  useEffect(() => {
    const [app, name] = answering.agent.split("/");
    const at = `${answering.machine ?? ""}:${answering.agent}`;
    wanted.current = at;
    setChoice((c) => ({ ...c, model: null }));
    if (answering.agent === DEVELOPER || forkOf) return;
    getJson<AssistantOptionsAnswer>(`/api/assistant/options?app=${encodeURIComponent(app ?? "")}&agent=${encodeURIComponent(name ?? "")}`).then(
      (d) => wanted.current === at && d.choice?.model && d.choice.machine === (answering.machine ?? "") && setChoice((c) => (c.model ? c : { ...c, model: d.choice!.model })),
      () => {},
    );
  }, [answering.agent, answering.machine, !!forkOf]);
  const change = (patch: { model?: string | null; permission?: Permission; effort?: string | null }) => {
    setChoice((c) => ({ ...c, ...patch }));
    if (patch.model === undefined || answering.agent === DEVELOPER) return;
    const [app, name] = answering.agent.split("/");
    setSaveError("");
    sendJson("PUT", "/api/assistant/choice", { app, agent: name, machine: answering.machine ?? "", model: patch.model ?? "" }).catch((e: Error) => setSaveError(t("chat.modelSaveFailed", { error: e.message })));
  };

  // The session made for a first message that was refused takes the next try, too.
  const made = useRef<{ project: number; session: number } | null>(null);
  const send = async (turn: Turn, intentId?: string): Promise<string | null> => {
    try {
      let ref: number | null = null;
      if (project) {
        const chosen = { model: settings.model, permission: settings.permission, effort: settings.effort };
        if (made.current?.project === project.id) await patchSession(made.current.session, chosen);
        else made.current = { project: project.id, session: (await createSession({ project: project.id, mode: "checkout", ...chosen })).session.id };
        ref = made.current.session;
      }
      const row: Pick<ConversationView, "id" | "source" | "agent" | "machine" | "sid" | "ref"> = { id: "", source: project ? "develop" : "chat", agent: answering.agent, machine: answering.machine, sid: null, ref };
      const r = await startOn(reachOf(row, forkOf?.sid ?? null), settings, turn, intentId ? { intentId, timezone: browserZone() } : {});
      const id = r.conversation ?? `${STAND_IN}${r.run}`;
      const now = Date.now();
      setFresh({ ...row, id, app: answering.agent.startsWith("space/") ? null : answering.agent.split("/")[0]!, title: turn.message.split("\n")[0]!.slice(0, 40), state: "working", runId: r.run, unread: false, pinned: false, archived: false, parentId: null, createdAt: now, lastActiveAt: now });
      if (r.run) started(id, r.run, null);
      // Only what the person picked: the rest follows the Space, and the session keeps its model.
      if (!project) writeChoice(id, { ...(choice.permission ? { permission: choice.permission } : {}), ...(settings.model ? { model: settings.model } : {}), ...(settings.effort ? { effort: settings.effort } : {}) });
      primeStart(null);
      shell.reload();
      if (r.conversation) shell.go({ at: "talk", id });
      else onStandIn(id);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };

  // What a link, a card or a quick action brought: words for the box, or a message to send at once.
  const [error, setError] = useState("");
  const took = useRef(0);
  useEffect(() => {
    if (!prime || took.current === prime.at) return;
    took.current = prime.at;
    if (prime.send && prime.text) void send({ message: prime.text, images: [] }, prime.intentId).then((e) => setError(e ?? ""));
    else if (prime.text) setPrefill({ text: prime.text });
  }, [prime]);

  const begin = (key: Key, permission?: Permission) => {
    primeStart(null);
    setProject(null);
    setWho({ agent: ASSISTANT, machine: null });
    setPrefill({ text: t(key), before: true });
    // The box shows the level it was given, and the person can put it back.
    setChoice(({ permission: _, ...c }) => (permission && level === "ask" ? { ...c, permission } : c));
  };
  const own = { app: () => begin("talk.appStart", "edit"), dashboard: () => begin("talk.dashboardStart"), project: () => setPicking(true) };
  const name = project ? project.name : info ? localized(lang, info).title : who.agent;
  // Another agent than the usual one says what it is for.
  const about = !project && !forkOf && who.agent !== ASSISTANT && info ? localized(lang, info).description : "";
  return (
    <div className="tk tk-start">
      <div className="tk-start-col">
        <h1>{title ?? t("talk.start")}</h1>
        {about && <p className="tk-from">{about}</p>}
        {forkOf && (
          <p className="tk-from">
            {t("talk.copyOf", { title: talkTitle(forkOf) || t("talk.untitled") })}
            <button type="button" className="tk-icon" aria-label={t("talk.drop")} title={t("talk.drop")} onClick={() => primeStart(null)}><Glyph name="close" size={10} weight={1.6} /></button>
          </p>
        )}
        <TalkComposer
          session={{ id: "new", sid: forkOf?.sid ?? null, missing: false, runtime: null }}
          develop={null}
          settings={settings}
          agent={info}
          running={false}
          placeholder={t(project ? "talk.inProject" : "talk.startSay", { name })}
          rows={2}
          autoFocus={!matchMedia("(pointer: coarse)").matches}
          prefill={prefill}
          onSend={(turn) => send(turn)}
          onSettings={change}
          onPill={setMenuAt}
          before={<Who agents={shell.agents} who={who} project={project} info={info} settings={settings} fixed={!!forkOf} onWho={(w) => (setProject(null), setWho(w))} onNoProject={() => setProject(null)} onSettings={change} at={menuAt} onAt={setMenuAt} />}
        />
        {(error || saveError) && <p className="tk-error" role="alert">{error || saveError}</p>}
        {shortcuts.length > 0 && (
          <nav className="tk-begin">
            {shortcuts.map((s, i) =>
              // A person's own puts its words into the box, for them to go on with; it sends nothing.
              typeof s === "object" ? <button key={i} type="button" title={s.text} onClick={() => setPrefill({ text: s.text })}>{s.label}</button> : <button key={s} type="button" onClick={own[s]}>{t(`talk.${s}`)}</button>,
            )}
          </nav>
        )}
        <Parts place="start" />
      </div>
      {picking && <DirectoryPicker onCancel={() => setPicking(false)} onAdded={(p) => (primeStart(null), setProject(p), setPicking(false), setPrefill({ text: "", before: true }))} />}
    </div>
  );
}

/** Who answers: the agents, on which machine, and the model they begin with. */
function Who({ agents, who, project, info, settings, fixed, onWho, onNoProject, onSettings, at, onAt }: {
  agents: AgentInfo[];
  who: { agent: string; machine: string | null };
  project: ProjectView | null;
  info: AgentInfo | undefined;
  settings: { model: string | null; effort: string | null };
  /** A copy stays with who answered the original. */
  fixed: boolean;
  onWho: (w: { agent: string; machine: string | null }) => void;
  onNoProject: () => void;
  onSettings: (patch: { model?: string | null; effort?: string | null }) => void;
  at: string | null;
  onAt: (at: string | null) => void;
}) {
  const { t, lang } = useLang();
  const groups = groupAgents(agents.filter((a) => !BEHIND.has(`${a.app}/${a.name}`)));
  const name = project ? project.name : info ? localized(lang, info).title : who.agent;
  const mark = (a: AgentInfo, size: number) => <AgentMark icon={a.avatar} name={localized(lang, a).title} size={size} />;
  const people: TalkMenuItem[] = groups.map((g) => {
    const a = preferredMachine(g);
    const here = who.agent === g.key;
    const pick = (x: AgentInfo) => {
      rememberMachine(g.key, x.peer);
      onWho({ agent: g.key, machine: x.peer ?? null });
    };
    const machines = g.machines;
    return {
      key: g.key,
      label: localized(lang, a).title,
      lead: mark(a, 20),
      ...(machines.length > 1
        ? { hint: here ? (who.machine ?? t("talk.thisMachine")) : undefined, sub: { items: machines.map((x) => ({ key: x.peer ?? "", label: x.peer ?? t("talk.thisMachine"), selected: here && who.machine === (x.peer ?? null), disabled: !!x.stale, ...(x.stale ? { hint: t("talk.offline") } : {}), onPick: () => pick(x) })) } }
        : { selected: here && !project, disabled: !!a.stale, ...(a.stale ? { hint: t("talk.offline") } : a.peer ? { hint: a.peer } : {}), onPick: () => pick(a) }),
    };
  });
  const items: TalkMenuItem[] = [
    ...(project ? [{ key: "no-project", label: project.name, selected: true, hint: t("talk.drop"), onPick: onNoProject }] : []),
    ...(fixed ? [] : people),
    { key: "model", label: t("talk.model"), apart: true, hint: info?.modelOptions?.find((o) => o.value === settings.model)?.model ?? settings.model ?? t("talk.default"), disabled: !info?.modelOptions?.length, sub: { items: modelItems(info?.modelOptions ?? [], settings.model, info?.runtime ?? "", null, t, (model) => onSettings({ model })) } },
    { key: "effort", label: t("talk.effort"), hint: settings.effort ? t(EFFORT_KEY[settings.effort] ?? "talk.default") : t("talk.default"), sub: { items: effortItems(settings.effort, t, (effort) => onSettings({ effort })) } },
  ];
  return (
    <TalkMenu
      className="tk-who"
      buttonClass="tk-quiet"
      label={`${t("talk.who")}: ${name}`}
      button={<>{project ? <Glyph name="branch" size={16} /> : info ? mark(info, 20) : null}<span>{name}</span>{who.machine && !project && <small>{who.machine}</small>}</>}
      items={items}
      at={at}
      onAt={onAt}
    />
  );
}
