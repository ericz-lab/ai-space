import { useEffect, useMemo, useRef, useState } from "react";
import type { ConversationList, ConversationPatch, ConversationView } from "../../space/conversations/types.ts";
import { getJson, sendJson } from "../api.ts";
import type { ApprovalScope } from "../../space/runtimes/types.ts";
import { keepAsking } from "../live-stream.ts";
import { postAnswer, steerRun, stopRunAt } from "../run-follow.ts";
import { type Permission, type Turn, forkSession, patchSession } from "../develop/develop-api.ts";
import SideQuestion from "../develop/composer/SideQuestion.tsx";
import { commandOf, isEdited } from "../develop/develop-composer-rules.ts";
import { type RewindDone, undoRewind } from "../develop/develop-rewind-api.ts";
import type { DevTurn } from "../develop/develop-turns.ts";
import { toolKind } from "../develop/develop-turns.ts";
import { RewindDialog, RewindStrip, useRewindState } from "../develop/DevelopRewind.tsx";
import { PersonMessage } from "../develop/transcript/Turn.tsx";
import { DevelopTodoBar } from "../develop/transcript/TodoTool.tsx";
import { byFinger } from "../by-finger.ts";
import { useLang } from "../i18n.ts";
import { MAY_HAVE } from "../send-once.ts";
import { tellNarrow } from "../narrow.ts";
import { EmptyState, Loading } from "../States.tsx";
import { useRise } from "./above-keyboard.ts";
import { appOfTalk, itemKey, openItem, useFront } from "./app-front.ts";
import { useShell } from "./context.ts";
import { pageOfLink, usePageAddress, usePublished } from "./page-links.ts";
import OnItsWay from "./OnItsWay.tsx";
import Parts from "./Parts.tsx";
import { useRunsOn } from "./runs-on.ts";
import Start from "./Start.tsx";
import { Looking, StateMark } from "./TalkBlocks.tsx";
import { refusal } from "./ModelPill.tsx";
import TurnFailure from "./TurnFailure.tsx";
import TalkComposer from "./TalkComposer.tsx";
import TalkHead from "./TalkHead.tsx";
import { wholeImages } from "../chat-images.ts";
import { useStepLists } from "./TalkSteps.tsx";
import TalkTranscript from "./TalkTranscript.tsx";
import { useAgent, useDevelopSession, useJobs, useSessionModel, useTalk, useTalkLevel } from "./talk-live.ts";
import { type Added, type Choice, adopt, askAside, beginsAsOrder, begun as beginTurn, boxOf, closeAside, deliver, drain, dropFresh, forgetEnded, hitDone, holdQueue, knownOf, primeStart, putWords, reachOf, readChoice, releaseQueue, requeue, sentFrom, sentPictures, setAdded, setQueue, setSaying, settingsOf, setTold, started, unreadIn, unwatchQueue, useHit, useKnown, useWords, warmUp, watchQueue, writeChoice } from "./talk-state.ts";
import { TURNS, isSince } from "./talk-part.ts";
import { isTurnOf, personText, turnOfMessage } from "./talk-turns.ts";

/**
 * Any conversation (docs/unified-shell.md#the-shell): a chat with an agent here or on a peer, an
 * Orders topic, a Develop session; without an id, the start. One transcript, one box.
 */
export default function Talk({ id, agent, machine, about, onBegun, compact = false, slot = null }: { id: string | null; agent?: string; machine?: string; /** A new one: the app beside it. */ about?: string; /** Where a new one goes once it has an id; without it, to its own page. */ onBegun?: (id: string) => void; compact?: boolean; /** `compact`: where its menu goes, the tab above having its name. */ slot?: HTMLElement | null }) {
  const { t } = useLang();
  const shell = useShell();
  // A Space that names no conversation for a chat's answer: shown here until its row is in the list.
  const [standIn, setStandIn] = useState<string | null>(null);
  useEffect(() => setStandIn(null), [id, agent, machine]);
  const shown = id ?? standIn;
  const fresh = useKnown(shown ?? "").fresh;
  const begun = onBegun ?? ((to: string) => shell.go({ at: "talk", id: to }));
  const listed = shell.conversations.find((c) => c.id === shown);
  const known = useKnown(standIn ?? "");
  const grown = standIn ? shell.conversations.find((c) => (!!known.started && c.runId === known.started.runId) || (!!known.sid && c.sid === known.sid && c.agent === known.fresh?.agent)) : undefined;
  useEffect(() => {
    if (!standIn || !grown) return;
    adopt(standIn, grown.id);
    writeChoice(grown.id, readChoice(standIn));
    writeChoice(standIn, {});
    begun(grown.id);
  }, [standIn, grown?.id]);
  useEffect(() => {
    if (listed && fresh) dropFresh(listed.id);
  }, [listed, fresh]);
  const last = useRef(listed);
  if (listed) last.current = listed;
  const found = useUnlisted(shown && !listed && !fresh ? shown : null);
  if (!shown) return <Start agent={agent} machine={machine} about={about} onStandIn={setStandIn} onBegun={begun} />;
  // Just archived, it stays as it is while its row is read.
  const view = listed ?? fresh ?? (found === undefined && last.current?.id === shown ? last.current : found);
  if (view?.group) return <Group view={view} />;
  if (view) return <Conversation key={view.id} view={view} compact={compact} slot={slot} />;
  if (found === undefined) return <div className="tk"><Loading /></div>;
  return <div className="tk"><EmptyState title={t("talk.gone")} hint={t("talk.goneHint")} action={{ label: t("talk.startNew"), onClick: () => shell.go({ at: "start" }) }} /></div>;
}

/** A conversation the list leaves out: archived, or gone (null); undefined while it is asked for, for as long as that takes: a read that failed does not say it is gone. */
function useUnlisted(id: string | null): ConversationView | null | undefined {
  const { conversations, listed } = useShell();
  const [held, setHeld] = useState<{ id: string; view: ConversationView | null } | null>(null);
  useEffect(() => {
    // Before the list is here nothing says that it leaves this one out.
    if (!id || listed === false) return;
    const ctrl = new AbortController();
    const path = "/api/conversations?archived=1";
    keepAsking(path, () => getJson<ConversationList>(path), { signal: ctrl.signal }).then((d) => !ctrl.signal.aborted && setHeld({ id, view: d.conversations.find((c) => c.id === id) ?? null }), () => {});
    return () => ctrl.abort();
  }, [id, conversations, listed]);
  return held?.id === id ? held?.view : undefined;
}

/** Several agents answer a group, and Orders is where it is written to (docs/orders.md#groups). */
function Group({ view }: { view: ConversationView }) {
  const { t } = useLang();
  const shell = useShell();
  return <div className="tk"><EmptyState title={view.title || t("talk.untitled")} hint={t("talk.group")} action={{ label: t("talk.openOrders"), onClick: () => shell.go({ at: "tool", name: "orders", ...(view.ref !== null ? { ref: String(view.ref) } : {}) }) }} /></div>;
}

function Conversation({ view, compact, slot }: { view: ConversationView; compact: boolean; slot: HTMLElement | null }) {
  const { t } = useLang();
  const shell = useShell();
  const k = useKnown(view.id);
  const words = useWords(view.id);
  const agent = useAgent(shell.agents, view);
  const where = useRunsOn(shell.agents, view);
  const { session, error: sessionError, reload: reloadSession, put: putSession } = useDevelopSession(view);
  const reach = useMemo(() => reachOf({ ...view, sid: view.sid ?? k.sid ?? null }, session?.forkOf ?? null), [view.id, view.source, view.agent, view.machine, view.sid, view.ref, k.sid, session?.forkOf]);
  const jobs = useJobs(reach);
  const refresh = () => {
    shell.reload();
    reloadSession();
  };
  const talk = useTalk(view, reach, jobs, () => (shell.turnEnded?.(view.id), reloadSession()));
  const { running, runId, live } = talk;

  // What the next message goes with.
  const [choice, setChoice] = useState<Choice>(() => readChoice(view.id));
  const level = useTalkLevel(view, session?.projectId ?? null, shell.conversations.find((c) => c.id === view.parentId));
  const settings = settingsOf(session, choice, level);
  const change = (patch: { model?: string | null; permission?: Permission; effort?: string | null }) => {
    if (session) return void patchSession(session.id, patch).then((d) => putSession(d.session), (e: Error) => setNote(e.message));
    const next = { ...choice, ...patch };
    setChoice(next);
    writeChoice(view.id, next);
  };
  const [note, setNote] = useState("");
  const foot = useRise();
  const sessionModel = useSessionModel(reach);

  // Shown and seen: no longer unread. The one in the middle is marked by the shell.
  const [seen, setSeen] = useState(() => !document.hidden);
  useEffect(() => {
    const look = () => setSeen(!document.hidden);
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);
  useEffect(() => {
    if (compact && seen && view.unread) void sendJson("PATCH", `/api/conversations/${encodeURIComponent(view.id)}`, { read: true } satisfies ConversationPatch).then(shell.reload, () => {});
  }, [seen, view.unread, view.id]);

  // Messages: into the running turn where it takes them, else after it; the queue goes when the turn ends.
  const [sent, setSent] = useState(0);
  const [stopping, setStopping] = useState(false);
  useEffect(() => setStopping(false), [runId, running]);
  const latest = useRef({ reach, settings, runId, running });
  latest.current = { reach, settings, runId, running };
  // On the page from the press; its turn says it once the stream is open.
  useEffect(() => void (live && setSaying(view.id, undefined)), [!!live]);
  /** Before the message stops counting as on its way: the queue would go without it. */
  const held = (e: Error): never => {
    holdQueue(view.id, e.message);
    throw e;
  };
  const away = useRef(false);
  const begin = async (turn: Turn, over = settings): Promise<string | null> => {
    setSaying(view.id, turn);
    try {
      const { run } = await deliver(view.id, turn, (ask) => beginTurn(reach, over, turn, view.runId, ask).catch(held));
      // Left meanwhile: what was written after it still goes.
      if (run && away.current) watchQueue(reach, over, run);
      if (!run) setSaying(view.id, undefined);
      refresh();
      return null;
    } catch (e) {
      setSaying(view.id, undefined);
      return (e as Error).message;
    }
  };
  // The pages of this machine: a link to one opens it beside, and one published in a turn seen here comes by itself.
  const pages = usePageAddress(view.machine === null);
  const onLink = (e: React.MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
    const name = a instanceof HTMLAnchorElement ? pageOfLink(a.href, pages) : null;
    if (!name) return;
    e.preventDefault();
    shell.openTab({ kind: "page", id: name });
  };
  // What is open in its app beside it goes with the next message, once for each thing. An order cannot carry it: the message after it does.
  const front = useFront(appOfTalk(shell.apps, view)?.id);
  const item = openItem(front), open = item && !beginsAsOrder(reach) && itemKey(item) !== k.told ? item : null;
  const withOpen = (turn: Turn): Turn => {
    if (!open || commandOf(turn.message)) return turn;
    setTold(view.id, itemKey(open));
    return { ...turn, attach: { items: [open] } };
  };
  const send = async (said: Turn): Promise<string | null> => {
    const told = k.told;
    const turn = withOpen(said);
    setNote("");
    setSent((n) => n + 1);
    if (!running || !runId) {
      const failed = await begin(turn);
      // It did not go: neither did what went with it.
      if (failed && turn.attach) setTold(view.id, told);
      return failed;
    }
    // Nothing a running turn could take: it goes when that one ends.
    if (commandOf(turn.message)) return setQueue(view.id, (q) => [...q, turn]), null;
    let refused: string | null;
    try {
      refused = await deliver(view.id, turn, (ask) => steerRun(reach.base, runId, turn.message, turn.images.length ? turn.images : undefined, turn.attach, ask).then((no) => (no && requeue(view.id, turn), no), held));
    } catch (e) {
      // Nobody can say whether it arrived: the words are the person's again, not the next turn's.
      return (e as Error).message;
    }
    // The turn is over: it is in the queue already, for the next one.
    if (!refused) {
      sentPictures(view.id, runId, turn, true);
      setAdded(view.id, (a) => [...a, { text: turn.message, images: turn.images, run: runId, since: live?.startedAt }]);
    }
    return null;
  };
  useEffect(() => {
    if (!running && k.queue.length && k.refused === undefined) void drain(reach, settings, view.runId).then(refresh);
  }, [running, k.queue.length, isEdited(k.queue), k.refused, k.held, k.going.length]);
  // Left with messages waiting: they still go when the turn ends.
  useEffect(() => {
    unwatchQueue(view.id);
    away.current = false;
    return () => {
      away.current = true;
      const now = latest.current;
      if (!knownOf(view.id).queue.length) return;
      if (now.running && now.runId) watchQueue(now.reach, now.settings, now.runId);
      // The turn ended while a message was being edited: only that edit, closed as this goes, held the queue.
      else void drain(now.reach, now.settings, now.runId);
    };
  }, [view.id]);
  const waiting = unreadIn(k.added, [...(talk.history ?? []), ...(live ? [live] : [])]);
  // Read once is read: a transcript may not name what was added to its turn.
  useEffect(() => {
    if (waiting.length < k.added.length) setAdded(view.id, () => waiting);
  }, [waiting.length, k.added.length]);
  /** Its turn ended without it: the person has it back, to say again or to change. */
  const takeAdded = (a: Added) => setAdded(view.id, (all) => all.filter((x) => x !== a));
  const sayAgain = (a: Added) => {
    takeAdded(a);
    void send({ message: a.text, images: a.images }).then((e) => e && (setNote(e), setAdded(view.id, (all) => [...all, a])));
  };
  const stop = () => {
    if (!runId) return;
    setStopping(true);
    stopRunAt(reach.base, runId).catch((e: Error) => (setStopping(false), setNote(e.message)));
  };
  const answer = async (requestId: string, decision: "allow" | "deny", answers?: Record<string, string[]>, scope?: ApprovalScope) => {
    const failed = runId ? await postAnswer(reach.base, runId, requestId, decision, answers, scope) : null;
    shell.reload();
    return failed;
  };
  /** The turn was refused a tool it could not ask for: the next one may, and is asked to go on. */
  const allow = (tools: string[]) => {
    const files = tools.every((x) => toolKind(x) === "edit" || toolKind(x) === "write");
    const permission = files && settings.permission !== "edit" ? "edit" : "full";
    change({ permission });
    void begin({ message: t("talk.retryMessage"), images: [] }, { ...settings, permission }).then((e) => e && setNote(e));
  };

  /** An answer the last reply offers, pressed: said as the person's own words. */
  const choose = (words: string) => void send({ message: words, images: [] }).then((e) => e && setNote(refusal(e, t)));

  // A turn that failed: another model for the next one, or the same words again.
  const [modelAsked, setModelAsked] = useState(0);
  const openModel = () => setModelAsked((n) => n + 1);
  const again = (turn: DevTurn) => {
    setNote("");
    setSent((n) => n + 1);
    void wholeImages(turn.images ?? [], sentFrom(reach)).then((images) => begin({ message: personText(turn) ?? t("talk.goOn"), images }), (e: Error) => e.message).then((e) => e && setNote(refusal(e, t)));
  };

  // Its own record.
  const patch = (p: ConversationPatch) => void sendJson("PATCH", `/api/conversations/${encodeURIComponent(view.id)}`, p).then(shell.reload, (e: Error) => setNote(e.message));
  const [awaited, setAwaited] = useState<{ source: ConversationView["source"]; ref: number } | null>(null);
  const copy = awaited && shell.conversations.find((c) => c.source === awaited.source && c.ref === awaited.ref && c.machine === null);
  useEffect(() => {
    if (copy) shell.go({ at: "talk", id: copy.id });
  }, [copy?.id]);
  const fork = () => {
    if (view.source === "chat" || view.machine) {
      primeStart({ forkOf: { ...view, sid: reach.sid } });
      return shell.go({ at: "start", agent: view.agent, ...(view.machine ? { machine: view.machine } : {}) });
    }
    if (view.ref === null) return;
    const made = view.source === "develop" ? forkSession(view.ref).then((d) => d.session.id) : sendJson<{ topic: { id: number } }>("POST", `/api/orders/topics/${view.ref}/fork`).then((d) => d.topic.id);
    made.then((ref) => (setAwaited({ source: view.source, ref }), shell.reload()), (e: Error) => setNote(e.message));
  };
  // What cannot be gone on with here: words kept of a lost session, a conversation whose agent is gone, one its runtime archived.
  const closed = talk.kept ? t("talk.kept") : talk.archived ? t("talk.away", { sid: reach.sid ?? reach.forkOf ?? "" }) : "";
  const canFork = !closed && !!reach.sid && !running && !(view.source === "develop" && !!view.machine);

  // A Develop session goes back to an earlier message (docs/develop.md#checkpoints-and-rewind).
  const rewind = useRewindState(session);
  const [rewinding, setRewinding] = useState<DevTurn | null>(null);
  const [undoing, setUndoing] = useState(false);
  const rewound = (d: RewindDone) => {
    setRewinding(null);
    forgetEnded(view.id);
    setNote(d.exact ? "" : `${t("develop.rw.notExact")}: ${d.differ.slice(0, 5).join(", ")}`);
    rewind.reload();
    refresh();
  };

  // A search hit's message.
  const hit = useHit();
  const [reveal, setReveal] = useState<string | null>(null);
  useEffect(() => {
    if (hit?.key !== view.id || !talk.history) return;
    // In a turn that is not here yet: read as far as there first, and some before it, so that the way there does not bring the next part in.
    if (hit.seq < talk.from && talk.messages.length && talk.older && talk.older.state !== "failed") return talk.older.read(Math.max(0, hit.seq - 2 * TURNS));
    setReveal(turnOfMessage(talk.messages, hit.seq - talk.from, talk.history));
    hitDone();
  }, [hit, talk.history, talk.older?.state]);

  // The running turn's list of steps stands in the conversation; above the box only while it is out of view there.
  const lists = useStepLists(talk.history, live);
  const [listSeen, setListSeen] = useState(true);
  const turns = useMemo(() => [...(talk.history ?? []), ...(live ? [live] : [])], [talk.history, live]);
  usePublished({ sid: view.machine === null && !compact ? reach.sid : null, running, unread: view.unread, liveSince: live?.startedAt, lastSince: talk.history?.at(-1)?.startedAt }, (names) => shell.putBeside?.(view.id, names.map((name) => ({ kind: "page", id: name }))));
  // A transcript read meanwhile may tell it first.
  const begins = k.saying && !live && turns.at(-1)?.person?.trim() !== k.saying.message.trim() ? k.saying : null;
  // The message that begins a turn is shown as the turn will be, until it has no answer.
  // One the running turn has read arrived, whatever became of the answer.
  const heard = new Set(live?.steps.flatMap((s) => (s.kind === "steer" ? [s.text.trim()] : [])));
  const going = k.going.filter((g) => g.kept || ((g.asking || g.turn !== k.saying) && !heard.has(g.turn.message.trim())));
  const saying = going.some((g) => g.turn === begins) ? null : begins;
  const key = boxOf(view);
  return (
    <div className={`tk${compact ? " compact" : ""}`} ref={tellNarrow} onClick={onLink}>
      <TalkHead view={view} agent={agent} compact={compact} slot={slot} jobs={jobs} onPatch={patch} {...(canFork ? { onFork: fork } : {})} />
      <TalkTranscript view={view} reach={reach} session={session} talk={talk} lists={lists} onListSeen={setListSeen} agent={agent} onAnswer={answer} onAllow={allow} {...(!running && !closed && !begins && !going.length && !k.queue.length ? { onChoose: choose } : {})} onModel={openModel} onAgain={again} {...(session ? { onRewind: setRewinding, rewinds: talk.older ? rewind.state?.rewinds.filter((r) => isSince(turns, r.at)) : rewind.state?.rewinds, missed: talk.older ? rewind.state?.missed.filter((m) => isSince(turns, m.at)) : rewind.state?.missed } : {})} reveal={reveal} onRevealed={() => setReveal(null)} sent={sent}>
        {view.source === "topic" && !reach.sid && view.ref !== null && !view.machine && <TopicOrders topic={view.ref} mark={view.lastActiveAt} />}
        {/* Of a turn that is over, the transcript says whether it was read. */}
        {waiting.map((a, i) => (running && a.run === runId ? (
          <div key={i} className="tk-waiting"><PersonMessage text={a.text} images={a.images} extra={<small>{t("talk.added")}</small>} /></div>
        ) : (talk.history || talk.error) && (
          <div key={i} className="tk-waiting tk-way">
            <PersonMessage text={a.text} images={a.images} extra={<small>
              <span>{t("talk.unread")}{!!a.lostImages && ` ${t("talk.kept.images", { n: a.lostImages })}`}</span>
              <span className="tk-way-acts">
                <button type="button" className="tk-quiet" onClick={() => sayAgain(a)}>{t("talk.sendAgain")}</button>
                <button type="button" className="tk-quiet" onClick={() => (takeAdded(a), putWords(view.id, a.text, a.images))}>{t("talk.stopAsking")}</button>
              </span>
            </small>} />
          </div>
        )))}
        {going.map((g) => <OnItsWay key={g.id} at={view.id} going={g} back={(turn) => putWords(view.id, turn.message, turn.images)} onBegan={(b) => (started(view.id, b.run, view.runId, g.turn), refresh())} />)}
        {saying && !commandOf(saying.message) && <PersonMessage text={saying.message} images={saying.images} />}
        {(running || saying) && !live && talk.link !== "lost" && <p className="tk-workline tk-starting"><StateMark state="working" /><span>{t("talk.working")}</span></p>}
        {talk.link === "lost" && running && <p className="tk-note" role="status">{t("talk.lost", { error: talk.reason })}<button type="button" className="tk-pill" onClick={() => (talk.again(), refresh())}>{t("talk.again")}</button></p>}
        {/* It died before its message reached the transcript: told on its own, and there is no turn here to send again. */}
        {!running && view.state === "failed" && talk.failure && (talk.history || talk.error) && !isTurnOf(turns.at(-1), talk.failure) && <TurnFailure error={talk.failure.error} source={talk.failure.source} machine={view.machine} acts={{ onModel: openModel }} />}
      </TalkTranscript>
      {!compact && <Parts place="talk" />}
      <div className="tk-foot" ref={foot}>
        {rewind.state?.open && !running && (
          <RewindStrip record={rewind.state.open} busy={undoing} onUndo={() => {
            if (!session) return;
            setUndoing(true);
            undoRewind(session.id).then(rewound, (e: Error) => setNote(e.message)).finally(() => setUndoing(false));
          }} />
        )}
        {!listSeen && <DevelopTodoBar items={lists.now} running />}
        {session?.missing && <p className="tk-error" role="alert">{t("develop.missing", { path: session.cwd })}</p>}
        {sessionError && <p className="tk-error" role="alert">{t("talk.noSession", { error: sessionError })}</p>}
        {k.refused !== undefined && k.queue.length > 0 && <p className="tk-error" role="alert">{k.refused === MAY_HAVE ? t("chat.mayHave") : t("talk.queueWaits", { error: refusal(k.refused, t) })}<button type="button" className="tk-quiet" onClick={() => setQueue(view.id, (q) => q)}>{t("talk.again")}</button></p>}
        {note && <p className="tk-error" role="alert">{note}</p>}
        {!closed && open && front && <Looking what={front.summary} onDrop={() => setTold(view.id, itemKey(open))} />}
        {k.aside && <SideQuestion key={k.aside.question} aside={k.aside} base={reach.base} onClose={() => closeAside(view.id)} />}
        {closed ? <p className="tk-note">{closed}</p> : <TalkComposer
          session={{ id: key, sid: reach.sid, missing: session?.missing ?? false, runtime: session?.runtime ?? sessionModel?.runtime ?? null }}
          develop={typeof key === "number" ? key : null}
          settings={settings}
          agent={agent}
          running={running}
          report={talk.report}
          usage={session?.usage ? { costUsd: session.usage.costUsd ?? undefined, estimated: !!session.usage.estimated, contextTokens: session.usage.contextTokens ?? undefined, contextWindow: session.usage.contextWindow ?? undefined } : undefined}
          placeholder={t("talk.reply")}
          autoFocus={!compact && !byFinger()}
          prefill={words}
          queueTitle={!k.held ? (k.queue.every((x) => x.behind) ? t("talk.behind") : undefined) : <><span>{t("talk.kept.queue")}{k.held.lostImages > 0 && ` ${t("talk.kept.images", { n: k.held.lostImages })}`}</span><button type="button" className="tk-quiet" onClick={() => releaseQueue(view.id)}>{t("talk.kept.sendAll")}</button></>}
          onWriting={() => shell.machines.some((m) => m.name === view.machine && !m.online) || warmUp(reach, settings)}
          onSend={send}
          onQueue={(turn) => {
            setQueue(view.id, (q) => [...q, withOpen(turn)]);
            // Its last words came after the person had left.
            if (away.current && runId) watchQueue(reach, settings, runId);
          }}
          onStop={stop}
          stopping={stopping}
          onSettings={change}
          modelAsked={modelAsked}
          runsOn={session ? { runtime: session.runtime } : sessionModel}
          where={where}
          queue={k.queue}
          onQueueChange={(q) => setQueue(view.id, q)}
          prompts={turns.flatMap((x) => personText(x) ?? [])}
          onAside={(question) => void askAside(reach, settings, question)}
          onNew={() => shell.go({ at: "start", agent: view.agent, ...(view.machine ? { machine: view.machine } : {}) })}
          {...(canFork ? { onFork: fork } : {})}
        />}
      </div>
      {session && rewinding && <RewindDialog session={session} turn={rewinding} onClose={() => setRewinding(null)} onDone={rewound} />}
    </div>
  );
}

/** A topic whose lead has not begun: the words it was given. */
function TopicOrders({ topic, mark }: { topic: number; mark: number }) {
  const [orders, setOrders] = useState<{ id: number; text: string }[]>([]);
  useEffect(() => {
    let gone = false;
    getJson<{ orders: { id: number; text: string }[] }>(`/api/orders/topics/${topic}`).then((d) => !gone && setOrders(d.orders), () => {});
    return () => {
      gone = true;
    };
  }, [topic, mark]);
  return <>{orders.map((o) => <PersonMessage key={o.id} text={o.text} />)}</>;
}
