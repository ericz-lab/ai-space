import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type ConversationView, ownWords } from "../../space/conversations/types.ts";
import { byUse, groupAgents, groupKeyOf, preferredMachine, rememberMachine, rememberedMachine } from "../agent-groups.ts";
import { type AgentInfo, getJson, sendJson } from "../api.ts";
import type { AssistantOptionsAnswer } from "../assistant-choice.ts";
import { DEVELOPER, type Permission, type ProjectView, type SessionKey, type Turn } from "../develop/develop-api.ts";
import { type PlainBar, moveBox } from "../develop/DevelopComposer.tsx";
import { PersonMessage } from "../develop/transcript/Turn.tsx";
import { isLoopbackHost } from "../../space/develop/preview-rules.ts";
import { cutText } from "../../space/text.ts";
import { byFinger } from "../by-finger.ts";
import { browserZone } from "../format.ts";
import { Glyph } from "../Glyph.tsx";
import { type Key, localized, useLang } from "../i18n.ts";
import type { Send } from "../send-once.ts";
import { tellNarrow } from "../narrow.ts";
import { useAboveKeyboard } from "./above-keyboard.ts";
import { itemKey, openItem, tookWords, useBrought, useFront } from "./app-front.ts";
import { useShell } from "./context.ts";
import EarlierChats from "./EarlierChats.tsx";
import { useInterface } from "./interface-data.ts";
import { modelToStart, onLastHarness, refusal } from "./ModelPill.tsx";
import { StartSession } from "./start-session.ts";
import { type Began, rowOf, startKey } from "./kept.ts";
import OnItsWay from "./OnItsWay.tsx";
import Parts from "./Parts.tsx";
import { useReadiness } from "./readiness.ts";
import { type At, atApp, runHere, useRunsOn } from "./runs-on.ts";
import { readArchived } from "./shell-data.ts";
import StartDevices from "./StartDevices.tsx";
import StartPlace, { useProjects } from "./StartPlace.tsx";
import StartSetup, { StartLimited } from "./StartSetup.tsx";
import { EXAMPLES, type Example, agentOn, cardOpen, firstPlace, lackOf, offered, readBegun, readLast, readLater, settle, underBox, writeBegun, writeLast, writeLater } from "./start-rules.ts";
import { AgentMark, Looking, StateMark } from "./TalkBlocks.tsx";
import TalkComposer from "./TalkComposer.tsx";
import { TalkMenu, type TalkMenuItem } from "./TalkMenu.tsx";
import { useAgent, useLevel } from "./talk-live.ts";
import { STAND_IN, type Choice, type Going, boxOf, conversationId, deliver, handQueue, holdQueue, primeStart, putWords, reachOf, readChoice, setFresh, setQueue, setSaying, setTold, startOn, started, useKnown, usePrime, warmUp, watchQueue, writeChoice } from "./talk-state.ts";
import { talkTitle } from "./talk-title.ts";

const ASSISTANT = "space/assistant";
/** How many agents the list shows before "More". */
const FIRST = 5;
/** How long the page keeps quiet about what it still looks up: who answers, in which project, and whether anyone can. */
const WAIT_MS = 1500;
/** Agents a person does not begin with: they answer from a page of their own. */
const BEHIND = new Set([DEVELOPER, "space/ui-fixer", "space/page-editor"]);

/** Whether this Space has had a conversation, an archived one too; null until that is known. One that cannot be read says so of none. */
function useBegun(): boolean | null {
  const { conversations, listed } = useShell();
  const [begun, setBegun] = useState<boolean | null>(() => readBegun() || null);
  const some = conversations.length > 0;
  useEffect(() => {
    if (begun || !listed) return;
    let gone = false;
    const know = (yes: boolean, keep = yes) => {
      if (gone) return;
      if (keep) writeBegun();
      setBegun(yes);
    };
    if (some) know(true);
    else readArchived().then((a) => know(a.length > 0), () => know(true, false));
    return () => void (gone = true);
  }, [listed, some]);
  return begun;
}

/**
 * A new conversation: the question, the box, and one line of beginnings. The first message makes the
 * conversation and gives it its address; the answer goes on streaming there.
 */
export default function Start({ agent, machine, about: app, onBegun, onStandIn }: {
  agent?: string;
  machine?: string;
  /** The app beside it: the conversation is with its agent, and knows what the app shows. */
  about?: string;
  /** It has an id. */
  onBegun: (id: string) => void;
  /** The Space named no conversation for the first message: show it under this key meanwhile. */
  onStandIn: (key: string) => void;
}) {
  const { t, lang } = useLang();
  const shell = useShell();
  const { title, shortcuts } = useInterface().now.layout;
  const primed = usePrime();
  const prime = app ? null : primed;
  // What the app shows as the first message goes; the person may leave it out.
  const front = useFront(app);
  const [dropped, setDropped] = useState("");
  const looking = front && front.summary !== dropped ? front : null;
  const [place, setPlace] = useState(() => firstPlace({ agent, machine }, ASSISTANT, readLast()));
  // Before the page is painted: "New" pressed on an agent's start shows the last project at once.
  const address = useRef(`${agent} ${machine}`);
  useLayoutEffect(() => {
    if (address.current === `${agent} ${machine}`) return;
    address.current = `${agent} ${machine}`;
    setPlace(firstPlace({ agent, machine }, ASSISTANT, readLast()));
  }, [agent, machine]);
  // The person left the project here, or chose a machine: the next start is there and without one if this one is sent so.
  const left = useRef(false);
  const [picking, setPicking] = useState<string | null>(null);
  const [prefill, setPrefill] = useState<PlainBar["prefill"]>(null);
  const [choice, setChoice] = useState<Choice>({});
  const [saveError, setSaveError] = useState("");
  // A copy is of the conversation with whom the address names; "New" pressed meanwhile is a new one.
  const forkOf = prime?.forkOf && prime.forkOf.agent === agent && prime.forkOf.machine === (machine ?? null) ? prime.forkOf : null;
  // Words brought from elsewhere, and a copy, are for whom they name, else for the assistant here, not for the last project.
  const brought = !!prime?.text || !!forkOf;
  const project = brought ? null : place.project;
  const who = brought && !place.settled ? { agent: ASSISTANT, machine: null } : { agent: place.agent, machine: place.machine };
  const waiting = !place.settled && !place.project && !brought;
  const { read, reload } = useProjects(who.machine);
  const online = !shell.machines.some((m) => m.name === place.machine && !m.online);
  useLayoutEffect(() => {
    if (!brought) setPlace((p) => settle(p, { projects: read.projects, failed: !!read.old || !!read.error }, online, ASSISTANT));
  }, [read, online, brought, place.settled]);
  useEffect(() => {
    if (!waiting) return;
    const late = setTimeout(() => setPlace((p) => (p.project ? p : { ...p, settled: true })), WAIT_MS);
    return () => clearTimeout(late);
  }, [waiting]);
  // What was brought is for this visit.
  useEffect(() => (app ? undefined : () => primeStart(null)), []);
  const answering = project ? { agent: DEVELOPER, machine: who.machine } : who;
  const info = useAgent(shell.agents, answering);
  // Whether anything there can answer. Only certainty that nothing does holds a message back.
  const ready = useReadiness(answering.machine);
  const lacks = ready.now?.canSend === false ? ready.now : null;
  const lack = lacks ? lackOf(lacks) : "";
  // Put away for what is missing now; something else missing, or Send, brings the card back.
  const [later, setLater] = useState(readLater);
  // The person says it answers all the same (what is missing then): nothing is held for that any more.
  const [anyway, setAnyway] = useState("");
  // Send was held after another look.
  const [refused, setRefused] = useState("");
  const [connected, setConnected] = useState(false);
  const lacked = useRef<string | null>(null);
  const at = ready.now?.machine;
  useEffect(() => {
    if (lacks) lacked.current = lacks.machine;
    const came = ready.now?.state === "ready" && lacked.current === ready.now.machine;
    setConnected(came);
    if (came) shell.reload();
    if (came || lacked.current !== at) lacked.current = lacks ? lacks.machine : null;
  }, [ready.now?.state, at]);
  const putAway = (away: boolean) => {
    setLater(away ? lack : "");
    writeLater(away ? lack : "");
  };
  /** Before a message goes: a look at what is there now, since someone may have just signed in. */
  const heldBack = async (): Promise<string | null> => {
    const known = ready.now ?? (await ready.read());
    if (!known || known.canSend || lackOf(known) === anyway) return null;
    const again = await ready.recheck();
    const still = again && lackOf(again);
    if (!still || still === anyway) return null;
    putAway(false);
    setRefused(still);
    return t("talk.setup.held");
  };
  const level = useLevel(answering.agent, project?.id ?? null, answering.machine);
  // An app is made with leave to edit where the Space would ask first. The box shows it, and the person can put it back.
  const [edits, setEdits] = useState(false);
  const permission = choice.permission ?? (edits && !project && level === "ask" ? "edit" : undefined);
  // Nobody picked and the default is signed out: the button shows what stands in, and the message goes to that.
  const settings = { model: forkOf ? choice.model ?? null : modelToStart(info, choice.model ?? onLastHarness(info?.standIn, info?.gateway)), permission: permission ?? level, effort: choice.effort ?? null };

  // The Space keeps the model picked for each agent on each machine (docs/assistant.md#choices-and-options), the
  // Developer's too; this browser keeps its last answer, so the box names it at once.
  const [app0 = "", name0 = ""] = answering.agent.split("/");
  const pickedAt = `start:${answering.machine ?? ""}:${answering.agent}`;
  const wanted = useRef("");
  useLayoutEffect(() => {
    wanted.current = pickedAt;
    setChoice((c) => ({ ...c, model: forkOf ? null : readChoice(pickedAt).model ?? null }));
    if (forkOf) return;
    const q = new URLSearchParams({ app: app0, agent: name0 });
    getJson<AssistantOptionsAnswer>(`/api/assistant/options?${q}`).then((d) => {
      const model = d.picked?.[answering.machine ?? ""];
      // Another place is shown by now, or the person picked meanwhile.
      if (wanted.current !== pickedAt) return;
      writeChoice(pickedAt, model ? { model } : {});
      setChoice((c) => ({ ...c, model: model ?? null }));
    }, () => {});
  }, [pickedAt, !!forkOf]);
  const change = (patch: { model?: string | null; permission?: Permission; effort?: string | null }) => {
    setChoice((c) => ({ ...c, ...patch }));
    if (patch.model === undefined || forkOf) return;
    wanted.current = "";
    writeChoice(pickedAt, patch.model ? { model: patch.model } : {});
    setSaveError("");
    sendJson("PUT", "/api/assistant/choice", { app: app0, agent: name0, machine: answering.machine ?? "", model: patch.model ?? "" }).catch((e: Error) => setSaveError(t("chat.modelSaveFailed", { error: e.message })));
  };

  const goTo = (agent: string, machine: string | null, project: ProjectView | null = null) => setPlace({ agent, machine, project, settled: true });
  // An app elsewhere whose conversations the person has run here: this one too, once the list says it can.
  const local = project || forkOf ? undefined : runHere(shell.agents, who);
  const moves = local && !local.stale && who.machine !== null && rememberedMachine(who.agent) === "" ? local.id : null;
  useLayoutEffect(() => {
    if (moves) goTo(moves, null);
  }, [moves]);
  const runOn = (to: At) => {
    rememberMachine(atApp(to).agent, to.machine ?? undefined);
    goTo(to.agent, to.machine);
  };
  const where = useRunsOn(shell.agents, answering, forkOf ? undefined : runOn);
  // The session made for a first message that was refused takes the next try, too.
  const [session] = useState(() => new StartSession());
  /** The first message's words are being written: its process starts now, where something there can answer. */
  const warm = () => {
    if (!online || waiting || ready.now?.canSend === false) return;
    warmUp(reachOf({ id: "", source: project ? "develop" : "chat", agent: answering.agent, machine: answering.machine, sid: null, ref: null }, forkOf?.sid ?? null), settings, project?.id ?? null);
  };
  const [sending, setSending] = useState<Turn | null>(null);
  // On its way: the page looks as the conversation will, which opens with the Space's answer. Refused, it is the start again.
  const [going, setGoing] = useState<Turn | null>(null);
  const box = startKey(app);
  const { going: onTheirWay, queue } = useKnown(box);
  const asking = onTheirWay.find((g) => g.asking && g.turn === going);
  /** A conversation begun here is known before the list has it; its key. */
  const begins = (row: Pick<ConversationView, "id" | "source" | "agent" | "machine" | "sid" | "ref">, r: { run: string | null; conversation: string | null }, turn: Turn): string => {
    const id = r.conversation ?? `${STAND_IN}${r.run}`;
    const now = Date.now();
    setFresh({ ...row, id, app: row.agent.startsWith("space/") ? null : row.agent.split("/")[0]!, title: cutText(ownWords(turn.message).split("\n")[0]!, 40), state: "working", runId: r.run, unread: false, pinned: false, archived: false, parentId: null, createdAt: now, lastActiveAt: now }, !forkOf);
    if (r.run) {
      started(id, r.run, null, turn);
      setSaying(id, turn);
    }
    return id;
  };
  const here = useRef(true);
  useEffect(() => ((here.current = true), () => void (here.current = false)), []);
  const open = (conversation: string | null, id: string, at: SessionKey) => {
    shell.reload();
    handQueue(box, id);
    // The person went elsewhere meanwhile, and is left there: the list has it.
    if (!here.current) return;
    // What is being written is for the conversation by now.
    const more = moveBox(box, at);
    if (more?.text.trim() || more?.images.length) putWords(id, more.text, more.images);
    if (conversation) onBegun(id);
    else onStandIn(id);
  };
  // A message an earlier page left here goes to whom it was written, whoever is chosen now.
  const shownAs = {
    at: box,
    back: (turn: Turn) => setPrefill({ text: turn.message, images: turn.images }),
    onBegan: (b: Began, { post, turn }: Going) => {
      const row = post && rowOf(post);
      if (!row) return shell.reload();
      const conversation = b.conversation && conversationId(row.machine, b.conversation);
      const id = begins(row, { run: b.run, conversation }, turn);
      open(conversation, id, boxOf({ ...row, id }));
    },
  };
  // Among the unsent from the press: the look at who answers and the project's session take their time before it leaves.
  const send = (turn: Turn, intentId?: string): Promise<string | null> => deliver(box, turn, (ask) => sendFirst(turn, ask, intentId)).then((failed) => (failed && holdQueue(box, failed), failed));
  const sendFirst = async (turn: Turn, ask: Send, intentId?: string): Promise<string | null> => {
    setSending(turn);
    try {
      const held = await heldBack();
      if (held) return held;
      setGoing(turn);
      // What is on the page now is what goes.
      goTo(who.agent, who.machine, project);
      const ref = project ? await session.take(project.id, who.machine, { model: settings.model, permission: settings.permission, effort: settings.effort }, ask) : null;
      const row: Pick<ConversationView, "id" | "source" | "agent" | "machine" | "sid" | "ref"> = { id: "", source: project ? "develop" : "chat", agent: answering.agent, machine: answering.machine, sid: null, ref };
      const r = await startOn(reachOf(row, forkOf?.sid ?? null), settings, turn, { ...(intentId ? { intentId, timezone: browserZone() } : {}), ...(looking && !project ? { context: looking } : {}) }, ask);
      const id = begins(row, r, turn);
      const item = openItem(looking ?? front);
      if (item) setTold(id, itemKey(item));
      // Only what the person picked, or what stood in: the rest follows the Space, and a session here keeps its own.
      if (!project || who.machine) writeChoice(id, { ...(permission ? { permission } : {}), ...(settings.model ? { model: settings.model } : {}), ...(settings.effort ? { effort: settings.effort } : {}) });
      if (project) writeLast({ machine: who.machine, project });
      else if (left.current) writeLast({ machine: who.agent === ASSISTANT ? who.machine : null, project: null });
      if (!app) primeStart(null);
      open(r.conversation, id, boxOf({ ...row, id }));
      if (!here.current && r.run) watchQueue(reachOf({ ...row, id }), settings, r.run);
      return null;
    } catch (e) {
      return (e as Error).message;
    } finally {
      setSending(null);
      setGoing(null);
    }
  };

  // What a link, a card or a quick action brought: words for the box, or a message to send at once.
  const [error, setError] = useState("");
  useEffect(() => setError(""), [lack, anyway]);
  const took = useRef(0);
  useEffect(() => {
    if (!prime || took.current === prime.at) return;
    took.current = prime.at;
    if (prime.send && prime.text) void send({ message: prime.text, images: [] }, prime.intentId).then((e) => {
        setError(e ? refusal(e, t) : "");
        // Not sent: the words wait in the box.
        if (e) setPrefill({ text: prime.text! });
      });
    else if (prime.text) setPrefill({ text: prime.text });
  }, [prime]);

  const brings = useBrought(app);
  useEffect(() => {
    if (!app || !brings) return;
    setPrefill(brings);
    tookWords(app);
  }, [brings]);

  const begin = (key: Key, edit = false) => {
    primeStart(null);
    left.current = false;
    goTo(ASSISTANT, null);
    setPrefill({ text: t(key), before: true });
    setChoice(({ permission: _, ...c }) => c);
    setEdits(edit);
  };
  /** An example only fills the box; the one about an app has the leave "Make an app" has. */
  const propose = (e: Example) => {
    setPrefill({ text: t(`talk.try.${e}.text`), before: e === "notes" });
    setChoice(({ permission: _, ...c }) => c);
    setEdits(e === "app");
  };
  const own = { app: () => begin("talk.appStart", true), dashboard: () => begin("talk.dashboardStart"), project: () => setPicking("") };
  const people = shell.agents.filter((a) => !a.away && !BEHIND.has(groupKeyOf(a)));
  const leave = () => void (left.current ||= !!project);
  const moveTo = (to: string | null) => {
    left.current = true;
    // The same app's agent, where that machine can run it.
    if (to === atApp(who).machine) return runOn(atApp(who));
    if (to === null && local && !local.stale) return runOn({ agent: local.id, machine: null });
    const next = agentOn(people, to, atApp(who).agent, ASSISTANT) ?? ASSISTANT;
    rememberMachine(next, to ?? undefined);
    goTo(next, to);
  };
  const takeProject = (p: ProjectView | null) => {
    if (p) primeStart(null);
    left.current = false;
    writeLast({ machine: who.machine, project: p });
    goTo(agentOn(people, who.machine, ASSISTANT, ASSISTANT) ?? ASSISTANT, who.machine, p);
    setPrefill({ text: "", before: true });
  };
  const begun = useBegun();
  // The card may be about to come: the examples wait for the answer, not longer than the names do.
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  const under = underBox(begun === false && !ready.now && !late ? null : begun, !forkOf && !project && who.agent === ASSISTANT && !cardOpen(lack, later, anyway), shortcuts);
  const page = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => tellNarrow(page.current), []);
  const above = useAboveKeyboard(page);
  const heading = title ?? t("talk.start");
  const name = waiting ? "" : project ? project.name : info ? localized(lang, info).title : who.agent;
  // Another agent than the usual one says what it is for.
  const about = !project && !forkOf && who.agent !== ASSISTANT && info ? localized(lang, info).description : "";
  return (
    <div className={`tk tk-start${waiting ? " waiting" : ""}${lacks && anyway !== lack ? " held" : ""}${going ? " going" : ""}${above === null ? "" : " stands"}`} style={above === null ? undefined : ({ "--tk-above": `${above}px` } as CSSProperties)} ref={page}>
      {going && (
        <div className="tk-scrollwrap">
          <div className="tk-scroll">
            <div className="tk-col">
              {asking ? <OnItsWay {...shownAs} going={asking} /> : (
                <>
                  <PersonMessage text={going.message} images={going.images} />
                  <p className="tk-workline tk-starting" role="status"><StateMark state="working" /><span>{t("talk.sending")}</span></p>
                </>
              )}
            </div>
          </div>
        </div>
      )}
      {!app && <div className="tk-start-top" aria-hidden="true" />}
      <div className="tk-start-col">
        <div className="tk-start-ask">
          {lacks ? (
            <StartSetup key={lack} now={lacks} ready={ready} there={!!lacks.machine || !isLoopbackHost(location.hostname)} name={lacks.machine || ready.space} open={later !== lack} onOpen={(open) => putAway(!open)} refused={refused === lack} anyway={anyway === lack} onAnyway={() => setAnyway(lack)} heading={app ? null : heading} />
          ) : (
            !app && <h1>{heading}</h1>
          )}
          {connected && <p className="tk-setup-line" role="status">{t("talk.setup.done")}</p>}
          {ready.now?.limited && <StartLimited limited={ready.now.limited} />}
          {about && <p className="tk-from">{about}</p>}
          {forkOf && (
            <p className="tk-from">
              {t("talk.copyOf", { title: talkTitle(forkOf) || t("talk.untitled") })}
              <button type="button" className="tk-icon" aria-label={t("talk.drop")} title={t("talk.drop")} onClick={() => primeStart(null)}><Glyph name="close" size={10} weight={1.6} /></button>
            </p>
          )}
          {looking && <Looking what={looking.summary} onDrop={() => setDropped(looking.summary)} />}
          {sending && !going && <p className="tk-setup-line" role="status"><span className="tk-workline"><StateMark state="working" />{t("talk.sending")}</span></p>}
          {onTheirWay.filter((g) => g.turn !== sending).map((g) => <OnItsWay key={g.id} {...shownAs} going={g} />)}
          <TalkComposer
            session={{ id: box, sid: forkOf?.sid ?? null, missing: false, runtime: null }}
            develop={null}
            settings={settings}
            agent={info}
            running={false}
            // On its way, the box is the conversation's already: as high, with the same things in it.
            placeholder={waiting ? "" : going ? t("talk.reply") : t(app ? "talk.aboutApp" : project ? "talk.inProject" : "talk.startSay", { name })}
            rows={going ? 1 : 2}
            autoFocus={!byFinger()}
            prefill={prefill}
            heldBy={anyway === lack ? "" : lack}
            queue={queue}
            queueTitle={t(sending ? "talk.behind" : "talk.notSent")}
            onQueue={(turn) => setQueue(box, (q) => [...q, turn])}
            onQueueChange={(q) => setQueue(box, q)}
            onWriting={warm}
            onSend={(turn) => send(turn)}
            onSettings={change}
            before={going ? undefined : <Who agents={people} rail={shell.rail} talks={shell.conversations} who={atApp(who)} developer={!!project} info={info} fixed={!!forkOf || !!app} onWho={(w) => (leave(), goTo(w.agent, w.machine))} />}
            where={where}
          />
          {!app && <StartPlace read={read} reload={reload} machines={shell.machines} agents={people} machine={who.machine} project={project} fixed={!!forkOf} open={picking} onOpen={setPicking} onMachine={moveTo} onProject={takeProject} />}
          {(error || saveError) && <p className="tk-error" role="alert">{error || saveError}</p>}
        </div>
        {app && !machine && <EarlierChats app={app} />}
        {!app && under === "examples" && (
          <ul className="tk-try" aria-label={t("talk.try")}>
            {EXAMPLES.map((e) => (
              <li key={e}><button type="button" onClick={() => propose(e)}><strong>{t(`talk.try.${e}`)}</strong><small>{t(`talk.try.${e}.says`)}</small></button></li>
            ))}
          </ul>
        )}
        {!app && under === "shortcuts" && (
          <nav className="tk-begin">
            {shortcuts.map((s, i) =>
              // A person's own puts its words into the box, for them to go on with; it sends nothing.
              typeof s === "object" ? <button key={i} type="button" title={s.text} onClick={() => setPrefill({ text: s.text })}>{s.label}</button> : <button key={s} type="button" onClick={own[s]}>{t(`talk.begin.${s}`)}</button>,
            )}
          </nav>
        )}
        {!app && begun && !lacks && !going && <StartDevices />}
        {!app && <Parts place="start" />}
      </div>
    </div>
  );
}

/**
 * Who answers before the first message: the assistant and the agents the person pinned or talked with, each on
 * the machine the message goes to where that has it. With no other to choose it is a name, not a menu.
 */
export function Who({ agents, rail, talks, who, developer, info, fixed, onWho }: {
  agents: AgentInfo[];
  rail: string[];
  talks: ConversationView[];
  who: { agent: string; machine: string | null };
  /** In a project the Developer answers. */
  developer: boolean;
  info: AgentInfo | undefined;
  /** A copy stays with who answered the original. */
  fixed: boolean;
  onWho: (w: { agent: string; machine: string | null }) => void;
}) {
  const { t, lang } = useLang();
  const title = (g: { primary: AgentInfo }) => localized(lang, g.primary).title;
  const named = offered(groupAgents(agents), rail, talks, [ASSISTANT, who.agent]).sort((a, b) => title(a).localeCompare(title(b), lang));
  const groups = byUse(named, talks, Date.now(), FIRST, [ASSISTANT, who.agent]);
  const name = info ? localized(lang, info).title : developer ? "" : who.agent;
  const mark = (a: AgentInfo, size: number) => <AgentMark icon={a.avatar} name={localized(lang, a).title} size={size} />;
  const rows: TalkMenuItem[] = groups.map((g) => {
    const a = g.machines.find((m) => (m.peer ?? null) === who.machine) ?? preferredMachine(g);
    const elsewhere = (a.peer ?? null) !== who.machine;
    return {
      key: g.key,
      label: localized(lang, a).title,
      lead: mark(a, 20),
      selected: who.agent === g.key && !developer,
      disabled: !!a.stale,
      hint: a.stale ? t("talk.offline") : elsewhere ? (a.peer ?? t("talk.thisMachine")) : undefined,
      onPick: () => {
        // Chosen already: where it runs stays as it is.
        if (who.agent === g.key && !developer) return;
        rememberMachine(g.key, a.peer);
        onWho({ agent: g.key, machine: a.peer ?? null });
      },
    };
  });
  const items: TalkMenuItem[] = [...(developer ? [{ key: DEVELOPER, label: name, lead: info && mark(info, 20), selected: true }] : []), ...(fixed ? [] : rows)];
  const label = `${t("talk.who")}: ${name}`;
  const shown = <>{info ? mark(info, 20) : null}<span>{name}</span></>;
  if (items.every((i) => i.selected)) return <div className="tk-menuwrap tk-who"><span className="tk-quiet still" role="group" aria-label={label}>{shown}</span></div>;
  return (
    <TalkMenu
      className="tk-who"
      buttonClass="tk-quiet"
      label={label}
      button={shown}
      items={items}
      first={FIRST + (developer ? 1 : 0)}
    />
  );
}
