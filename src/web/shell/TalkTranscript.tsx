import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { type DelegationView, parseResultHeader } from "../../space/agents/delegation-view.ts";
import type { RunSource } from "../../space/agents/run-source.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { type AgentInfo, type AppInfo, getJson, peerApi } from "../api.ts";
import { ChatCards, cardApp } from "../ChatCards.tsx";
import { COUNT_ORDER, type DevTurn, type TurnCounts, turnChanges, turnCounts, turnDuration } from "../develop/develop-turns.ts";
import type { SessionView } from "../develop/develop-api.ts";
import type { MissedSnapshot, RewindRecord } from "../develop/develop-rewind-api.ts";
import { inSession, sessionPath } from "../develop/develop-rules.ts";
import { MissedNote, RewindMarker, placeMarkers, placeMissed } from "../develop/DevelopRewind.tsx";
import type { Answer } from "../develop/transcript/ApprovalCard.tsx";
import { TranscriptContext, noop, type TranscriptActions, useKeepPlace } from "../develop/transcript/context.ts";
import Markdown from "../develop/transcript/Markdown.tsx";
import { PlusMinus } from "../develop/transcript/Row.tsx";
import { CompactDivider, StepList } from "../develop/transcript/Steps.tsx";
import { PersonMessage, useNow } from "../develop/transcript/Turn.tsx";
import { fmtDuration } from "../format.ts";
import { Glyph } from "../Glyph.tsx";
import { type Key, useLang } from "../i18n.ts";
import { scrollBehavior } from "../motion.ts";
import { picturesAgain } from "../pictures-again.ts";
import { Loading } from "../States.tsx";
import { useShell } from "./context.ts";
import ShowCard from "./ShowCard.tsx";
import TurnFailure, { type FailureActs } from "./TurnFailure.tsx";
import { errorSaid, repeatsError, sourceOf } from "./failure-words.ts";
import { AppOffer, Ask, Child, Choices, Result, StateMark } from "./TalkBlocks.tsx";
import TalkOlder from "./TalkOlder.tsx";
import TalkSteps, { type useStepLists } from "./TalkSteps.tsx";
import { useFollow } from "./talk-follow.ts";
import type { Live } from "./talk-live.ts";
import { type Reach, askFile, sentFrom } from "./talk-state.ts";
import { bornHere } from "./talk-part.ts";
import { type Block, type Kept, type LaidTurn, cleanFor, deniedTools, isTurnOf, keptAt, keptIn, layTurns, mergeChildren, personText, placeChildren, refusedCalls, stepAbout, touchedApps } from "./talk-turns.ts";

/**
 * A conversation's turns as the shell shows them (docs/unified-shell.md#the-shell): what the person
 * said, one quiet line for the work, and the answer with what stands in it: something shown, a
 * child, a question. The work opens into Develop's own steps.
 */

const COUNT_KEY: Record<keyof TurnCounts, [Key, Key]> = {
  read: ["talk.read1", "talk.read"],
  changed: ["talk.changed1", "talk.changed"],
  commands: ["talk.commands1", "talk.commands"],
  searches: ["talk.searches1", "talk.searches"],
  web: ["talk.web1", "talk.web"],
  agents: ["talk.agents1", "talk.agents"],
  tools: ["talk.tools1", "talk.tools"],
};

type Work = Extract<Block, { kind: "work" }>;

/** "Read 3 files, ran a command, 48s": what a part of a turn did, in words; how the turn went stands on its last one. */
function useWorkWords(turn: DevTurn, { steps: work, last, sent }: Work): string {
  const { t, lang } = useLang();
  const refused = refusedCalls(work);
  const counts = turnCounts(work.filter((s) => !refused.some((r) => r === s)));
  const did = COUNT_ORDER.filter((k) => counts[k] > 0).map((k) => t(COUNT_KEY[k][counts[k] === 1 ? 0 : 1], { n: counts[k] }));
  // Nothing but helpers sent out: say that, not that it thought.
  if (!did.length && sent) did.push(t(COUNT_KEY.agents[sent === 1 ? 0 : 1], { n: sent }));
  if (refused.length) did.push(t(refused.length === 1 ? "talk.refused1" : "talk.refused", { n: refused.length }));
  const ms = last ? turnDuration(turn) : undefined;
  const head = last && turn.end === "interrupted" ? [t("talk.stopped")] : last && turn.end === "failed" ? [t("talk.failed")] : did.length ? [] : [t("talk.thought")];
  const words = [...head, ...did, ...(ms !== undefined && ms >= 1000 ? [fmtDuration(ms, lang)] : [])].join(t("talk.sep"));
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** This long after its last word, an agent that has not ended is working on something. */
const QUIET_MS = 2_000;

function WorkLine({ turn, line, waits, onAnswer, link }: { turn: DevTurn; line: Work; /** The agent waits for an answer. */ waits: boolean; onAnswer?: Answer; link: Live["link"] }) {
  const { t, lang } = useLang();
  const work = line.steps;
  const running = line.last && turn.end === "running";
  const [open, setOpen] = useState(false);
  const keep = useKeepPlace<HTMLButtonElement>(open);
  const now = useNow(running);
  // While it asks, the question says what is going on; the line is only the way to what was done before.
  // Words being written stand where the line was, so an answer without work does not lose it at its end. When nothing follows them the line comes back: the agent is at something.
  const said = turn.steps.at(-1);
  const saying = running && !work.length && said?.kind === "text" ? said.text.length : 0;
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    if (!saying) return;
    const timer = setTimeout(() => setQuiet(true), QUIET_MS);
    return () => clearTimeout(timer);
  }, [saying]);
  const words = useWorkWords(turn, waits ? { ...line, steps: work.filter((s) => s.kind !== "tool" || s.state !== "running") } : line);
  if (waits && !work.some((s) => s.kind !== "tool" || s.state !== "running")) return null;
  if (saying && !quiet && !turn.compacting && !turn.retry) return null;
  const time = running && turn.startedAt !== undefined && now - turn.startedAt >= 1000 ? fmtDuration(now - turn.startedAt, lang) : "";
  const doing = link === "retrying" ? t("talk.retrying") : turn.compacting ? t("develop.t.compacting") : turn.retry ? t(turn.retry.key, { detail: turn.retry.detail }) : stepAbout(work.findLast((s) => s.kind === "tool" && s.state === "running")) || t("talk.working");
  return (
    <div className={`tk-work ${line.last ? turn.end : "done"}`}>
      <button type="button" ref={keep.ref} className="tk-workline" disabled={!work.length} aria-expanded={work.length ? open : undefined} onClick={() => (keep.mark(), setOpen(!open))}>
        {running && !waits && <StateMark state="working" />}
        <span>{running && !waits ? doing : words}</span>
        {time && !waits && <small>{time}</small>}
        {work.length > 0 && <Glyph name="chevron" size={12} />}
      </button>
      {open && <div className="tk-steps"><StepList steps={work} onAnswer={onAnswer} /></div>}
    </div>
  );
}

/** The height the words of a running turn keep at most, in px: five lines. */
const HELD = 120;
/**
 * What a part of a turn says. While it runs its next words take the place of the last ones, and begin
 * as one line where several stood: the place keeps its height until the turn ends, so the end of the
 * conversation does not go up and down with every step.
 */
function Say({ text, live, running }: { text: string; live: boolean; running: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const held = useRef(0);
  useLayoutEffect(() => {
    const el = box.current;
    const words = el?.firstElementChild;
    if (!el || !(words instanceof HTMLElement)) return;
    held.current = running ? Math.max(held.current, Math.min(words.offsetHeight, HELD)) : 0;
    el.style.minHeight = `${held.current}px`;
  }, [text, running]);
  return <div className="tk-say" ref={box}><Markdown text={text} live={live} /></div>;
}

type TurnProps = {
  laid: LaidTurn;
  view: ConversationView;
  agent: AgentInfo | undefined;
  apps: AppInfo[];
  /** Children no step of the turn names. */
  kids: ConversationView[];
  delegations: ReadonlyMap<number, DelegationView>;
  offers: AppInfo[];
  last: boolean;
  link: Live["link"];
  /** Its beginning was left out: there to be read, or on its way. */
  earlier?: Live["earlier"];
  onEarlier?: () => void;
  onAnswer?: Answer;
  /** Go back to before this message (a Develop session). */
  onRewind?: (turn: DevTurn) => void;
  /** Open the turn's changes beside the conversation (a Develop session). */
  onChanges?: () => void;
  /** The running turn's list of steps came into view, or left it. */
  onListSeen?: (seen: boolean) => void;
  /** Allow what the turn was refused, and ask again. */
  onAllow?: (tools: string[]) => void;
  /** Send one of the answers it offers. */
  onChoose?: (answer: string) => void;
  /** How it failed, where it did. */
  error: string;
  /** On whose account it ran, as its run recorded it. */
  source: RunSource | undefined;
  acts?: FailureActs;
};

/** Memoised: a turn of the history keeps its identity, so a word that comes draws the running one only. */
const Turn = memo(function Turn({ laid, view, agent, apps, kids, delegations, offers, last, link, earlier, onEarlier, onAnswer, onRewind, onChanges, onListSeen, onAllow, onChoose, error: told, source, acts }: TurnProps) {
  const { t, lang } = useLang();
  const { turn } = laid;
  const running = turn.end === "running";
  const error = told || (running ? "" : errorSaid(laid.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n\n")));
  // Claude Code writes its error as its answer too: it is told once, below.
  const blocks = running || !error ? laid.blocks : laid.blocks.filter((b) => b.kind !== "text" || !repeatsError(b.text, error));
  const said = personText(turn);
  const files = running ? [] : turnChanges(turn);
  const waits = blocks.some((b) => b.kind === "ask");
  // The words the next ones will take the place of; those above a message are settled.
  const newest = blocks.findLast((b) => b.kind === "text" || b.kind === "added");
  const content: ReactNode[] = blocks.map((b) => {
    switch (b.kind) {
      case "work":
        return <WorkLine key={b.id} turn={turn} line={b} waits={b.last && waits} onAnswer={onAnswer} link={link} />;
      case "text":
        return <Say key={b.id} text={b.text} live={b.live} running={running && b === newest} />;
      case "show":
        return <div key={b.id} className="tk-show"><ShowCard kind={b.show.kind} id={b.show.id} machine={view.machine} /></div>;
      case "child": {
        // Known by its number alone (a peer's, one that is gone): its conversation stands under the turn it began in, if there is one.
        const of = b.view ?? delegations.get(b.delegation);
        return of && <Child key={b.id} parent={view} delegation={of} />;
      }
      case "ask":
        return onAnswer ? <div key={b.id} className="tk-alone"><Ask step={b.step} onAnswer={onAnswer} /></div> : null;
      case "added":
        return parseResultHeader(b.text) ? <Result key={b.id} text={b.text} /> : <PersonMessage key={b.id} text={b.text} images={b.images} />;
      case "list":
        return <TalkSteps key={b.id} items={b.items} end={turn.end} onSeen={onListSeen} />;
      case "compact":
        return <CompactDivider key={b.id} step={b.step} />;
    }
  });
  const denied = last && onAllow ? deniedTools(turn) : [];
  return (
    <div className={`tk-turn${last ? " last" : ""}`} data-turn={turn.id}>
      {said !== null && (parseResultHeader(said) ? <Result text={said} /> : <PersonMessage text={said} images={turn.images} extra={onRewind && turn.uuid ? <button type="button" className="develop-copy" title={t("develop.rw.hereHint")} onClick={() => onRewind(turn)}>{t("develop.rw.here")}</button> : null} />)}
      <div className="tk-answer">
        {earlier && <p className="tk-note tk-earlier">{t("talk.earlierLeft")}<button type="button" className="tk-pill" disabled={earlier === "reading"} onClick={onEarlier}>{t(earlier === "reading" ? "talk.stepsReading" : "talk.steps")}</button></p>}
        {content}
        {kids.map((c) => <Child key={c.id} parent={view} conversation={c} />)}
        {turn.cards?.length ? <ChatCards cards={turn.cards} apiBase={peerApi(view.machine)} agent={view.agent} app={agent ? cardApp(agent, apps, lang) : undefined} actionable={last && !running} /> : null}
        {offers.map((a) => <AppOffer key={a.id} app={a} />)}
        {onChanges && files.length > 0 && (
          <button type="button" className="tk-changes" onClick={onChanges}>
            {t(files.length === 1 ? "develop.t.changes1" : "develop.t.changes", { n: files.length })}
            <PlusMinus added={files.reduce((n, f) => n + f.added, 0)} removed={files.reduce((n, f) => n + f.removed, 0)} />
          </button>
        )}
        {!running && (error || turn.end === "failed") && <TurnFailure error={error} source={sourceOf(source, turn.model, agent?.gateway)} machine={view.machine} acts={last ? acts : undefined} />}
        {denied.length > 0 && (
          <p className="tk-note">
            {t("talk.notAllowed", { names: denied.join(", ") })}
            <button type="button" className="tk-pill" onClick={() => onAllow!(denied)}>{t("talk.allowRetry")}</button>
          </p>
        )}
        {onChoose && !error && laid.choices.length > 0 && <Choices choices={laid.choices} onChoose={onChoose} />}
      </div>
    </div>
  );
});

/** Each delegation the turns name by its number only (a restored transcript), read once. */
function useDelegations(ids: number[], local: boolean): { known: ReadonlyMap<number, DelegationView>; all: boolean } {
  const [known, setKnown] = useState<ReadonlyMap<number, DelegationView>>(new Map());
  const [missing, setMissing] = useState<ReadonlySet<number>>(new Set());
  const asked = useRef(new Set<number>());
  useEffect(() => {
    if (!local) return;
    for (const id of ids) {
      if (asked.current.has(id)) continue;
      asked.current.add(id);
      getJson<{ delegation: DelegationView }>(`/api/delegations/${id}`).then((d) => setKnown((m) => new Map([...m, [id, d.delegation]])), () => setMissing((s) => new Set([...s, id])));
    }
  }, [ids.join(","), local]);
  return { known, all: !local || ids.every((id) => known.has(id) || missing.has(id)) };
}

const NONE: ConversationView[] = [];
const NO_APPS: AppInfo[] = [];
const NOTHING_KEPT: ReadonlyMap<string, Kept> = new Map();

export default function TalkTranscript({ view, reach, session, talk, lists, onListSeen, agent, onAnswer, onAllow, onChoose, onModel, onAgain, onRewind, rewinds, missed, reveal, onRevealed, sent, children: after }: {
  view: ConversationView;
  reach: Reach;
  session: SessionView | null;
  talk: Live;
  lists: ReturnType<typeof useStepLists>;
  /** Whether the running turn's list is in view; the same function every time. */
  onListSeen: (seen: boolean) => void;
  agent: AgentInfo | undefined;
  onAnswer: Answer;
  onAllow: (tools: string[]) => void;
  /** Send an answer the newest turn offers; absent while a message is on its way, or where none can be sent. */
  onChoose?: (answer: string) => void;
  /** Open the model menu. */
  onModel: () => void;
  /** Send a turn's message again. */
  onAgain: (turn: DevTurn) => void;
  onRewind?: (turn: DevTurn) => void;
  rewinds?: RewindRecord[];
  /** Its turns that started without a snapshot of the files. */
  missed?: MissedSnapshot[];
  /** A turn to bring into view (a search hit). */
  reveal: string | null;
  onRevealed: () => void;
  /** Rises with each message the person sends: the end comes into view. */
  sent: number;
  /** Under the last turn: messages on their way, notes. */
  children?: ReactNode;
}) {
  const { t } = useLang();
  const shell = useShell();
  const { box, col, away, loose, toEnd, leave, hold } = useFollow(sent);
  const { history, live } = talk;
  // A Develop session's files and changes open beside the conversation.
  const code = session && view.ref !== null ? view.ref : null;
  const openTab = useRef(shell.openTab);
  openTab.current = shell.openTab;
  const cwd = session?.cwd ?? "";
  const sentAt = useMemo(() => sentFrom(reach), [reach.base, reach.sid, reach.forkOf]);
  const actions = useMemo<TranscriptActions>(() => ({
    cwd,
    onOpenFile: code === null ? noop : (path, line) => {
      askFile(code, sessionPath(cwd, path), line);
      openTab.current({ kind: "files", session: code });
    },
    onReview: code === null ? noop : () => openTab.current({ kind: "changes", session: code }),
    md: {
      ...(reach.sid ? {
        localImage: (path) => `${reach.base}/sessions/${encodeURIComponent(reach.sid!)}/image?path=${encodeURIComponent(path)}`,
        localFile: (path) => `${reach.base}/sessions/${encodeURIComponent(reach.sid!)}/file?path=${encodeURIComponent(path)}`,
      } : {}),
      ...(code === null ? {} : { opensFile: (path) => inSession(cwd, path) }),
    },
    ...(sentAt ? { sentImage: sentAt } : {}),
  }), [cwd, code, reach.base, reach.sid, sentAt]);
  const clean = useMemo(() => cleanFor(view.agent), [view.agent]);
  const all = useMemo(() => [...(history ?? []), ...(live ? [live] : [])], [history, live]);
  // What a turn says while the person reads away from its end stays, from the text it was at when they let go; back at the end it folds.
  const [kept, setKept] = useState(NOTHING_KEPT);
  if (!loose && kept.size) setKept(NOTHING_KEPT);
  else if (loose) {
    const now = new Map(all.flatMap((x) => {
      const at = kept.get(x.id);
      return at ? [[x.id, keptIn(x, clean, at)] as const] : x === live ? [[x.id, keptAt(x, clean)] as const] : [];
    }));
    if ([...now].some(([id, at]) => kept.get(id) !== at)) setKept(now);
  }
  const keptPast = history?.some((x) => kept.has(x.id)) ? kept : NOTHING_KEPT;
  const historyRows = useMemo(() => layTurns(history ?? [], clean, keptPast, lists.past), [history, clean, keptPast, lists.past]);
  // The running turn is laid apart, so a word that comes leaves the turns above as they are.
  const rows = useMemo(() => mergeChildren(live ? [...historyRows, ...layTurns([live], clean, kept, lists.now ? new Map([[live.id, lists.now]]) : undefined)] : historyRows), [historyRows, live, clean, kept, lists.now]);
  const past = live ? rows.slice(0, -1) : rows;
  const now = live ? rows.at(-1)! : null;
  const shownNow = new Set(now?.blocks.flatMap((b) => (b.kind === "show" ? [b.id] : [])));
  const laid = shownNow.size ? past.map((l) => (l.blocks.some((b) => shownNow.has(b.id)) ? { ...l, blocks: l.blocks.filter((b) => !shownNow.has(b.id)) } : l)) : past;
  const unread = rows.flatMap((l) => l.blocks.flatMap((b) => (b.kind === "child" && !b.view ? [b.delegation] : [])));
  const delegations = useDelegations(unread, !view.machine);
  // While older turns are not here, a child of one of them must not stand under a newer one.
  const born = shell.conversations.filter((c) => c.parentId === view.id && !c.archived && (!talk.older || bornHere(c, all)));
  const named = new Set(rows.flatMap((l) => l.blocks.flatMap((b) => {
    const to = b.kind === "child" ? (b.view ?? delegations.known.get(b.delegation))?.to : undefined;
    return [to?.session, to?.runId].flatMap((x) => x ?? []);
  })));
  const placed = delegations.all && born.length ? placeChildren(born, named, all) : new Map<string, ConversationView[]>();
  // An app is offered under the newest turn that touched it, unless a card of the conversation shows it already.
  const carded = new Set(rows.flatMap((l) => l.blocks.flatMap((b) => (b.kind === "show" && b.show.kind === "app" ? [b.show.id] : []))));
  const offers = new Map<string, AppInfo[]>();
  const offered = new Set<string>();
  for (const x of all.toReversed()) {
    if (x.end === "running") continue;
    const mine = touchedApps(x, shell.apps, view.machine).filter((a) => !offered.has(a.id) && !carded.has(a.name));
    mine.forEach((a) => offered.add(a.id));
    if (mine.length) offers.set(x.id, mine);
  }
  const markers = useMemo(() => placeMarkers(history ?? [], rewinds), [history, rewinds]);
  const bare = useMemo(() => placeMissed(history ?? [], missed, rewinds), [history, missed, rewinds]);
  const newest = live ?? history?.at(-1);
  const handlers = useRef({ onAnswer, onAllow, onChoose, onRewind, onModel, onAgain, newest });
  handlers.current = { onAnswer, onAllow, onChoose, onRewind, onModel, onAgain, newest };
  const stable = useMemo(() => ({
    answer: ((...a) => handlers.current.onAnswer(...a)) satisfies Answer as Answer,
    allow: (tools: string[]) => handlers.current.onAllow(tools),
    choose: (answer: string) => handlers.current.onChoose?.(answer),
    rewind: (turn: DevTurn) => handlers.current.onRewind?.(turn),
    acts: { onModel: () => handlers.current.onModel(), onRetry: () => handlers.current.newest && handlers.current.onAgain(handlers.current.newest) } satisfies FailureActs,
    changes: () => code !== null && openTab.current({ kind: "changes", session: code }),
  }), [code]);
  useEffect(() => (box.current ? picturesAgain(box.current) : undefined), []);
  useEffect(() => {
    if (!reveal || !history) return;
    const el = [...(col.current?.querySelectorAll<HTMLElement>("[data-turn]") ?? [])].find((x) => x.dataset.turn === reveal);
    if (el) {
      leave();
      el.scrollIntoView({ block: "start", behavior: scrollBehavior() });
      el.classList.add("tk-hit");
      setTimeout(() => el.classList.remove("tk-hit"), 2000);
    }
    onRevealed();
  }, [reveal, history]);
  // The transcript may not say that its newest turn failed: its run does. One that is not in it is told below (Talk.tsx).
  const failed = view.state === "failed" && !talk.running ? talk.failure : null;
  const failure = failed && isTurnOf(all.at(-1), failed) ? failed : null;
  const acts = failed && !failure ? undefined : stable.acts;
  const bareOf = (l: LaidTurn) => bare.get(l.turn.id) ?? (l === now ? bare.get("end") : undefined);
  const row = (l: LaidTurn, last: boolean) => (
    <Turn key={l.turn.id} laid={l} view={view} agent={agent} apps={shell.apps} kids={placed.get(l.turn.id) ?? NONE} delegations={delegations.known} offers={offers.get(l.turn.id) ?? NO_APPS} last={last} link={l === now ? talk.link : "ok"} source={l.turn.run?.source ?? (last ? failure?.source : undefined)}
      error={l.turn.error || (last && l.turn.end !== "running" ? (failure?.error ?? "") : "")} acts={acts}
      {...(l === now ? { onAnswer: stable.answer, onListSeen, earlier: talk.earlier, onEarlier: talk.readEarlier } : { onAllow: stable.allow, ...(last && onChoose ? { onChoose: stable.choose } : {}) })}
      {...(onRewind && !live ? { onRewind: stable.rewind } : {})} {...(code !== null ? { onChanges: stable.changes } : {})} />
  );
  return (
    <TranscriptContext.Provider value={actions}>
      <div className="tk-scrollwrap">
        <div className="develop-scroll tk-scroll" ref={box}>
          <TalkOlder older={talk.older} from={talk.from} box={box} hold={hold} />
          <div className="tk-col" ref={col}>
            {history === null && <Loading />}
            {talk.error && !all.length && !talk.running && <p className="tk-note" role="alert">{t("talk.noHistory", { error: talk.error })}</p>}
            {[...laid, ...(now ? [now] : [])].map((l, i, shown) => (
              <div key={l.turn.id} className="tk-row">
                {(markers.get(l.turn.id) ?? (l === now ? markers.get("end") : undefined))?.map((r) => <RewindMarker key={r.id} record={r} here={r.turnUuid === l.turn.uuid} />)}
                {bareOf(l) && <MissedNote missed={bareOf(l)!} />}
                {row(l, i === shown.length - 1)}
              </div>
            ))}
            {!now && bare.has("end") && <MissedNote missed={bare.get("end")!} />}
            {!now && markers.get("end")?.map((r) => <RewindMarker key={r.id} record={r} here={false} />)}
            {after}
          </div>
        </div>
        {away && <button type="button" className="tk-latest" onClick={() => toEnd()}><Glyph name="down" size={12} weight={1.6} /> {t("talk.latest")}</button>}
      </div>
    </TranscriptContext.Provider>
  );
}
