import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { type DelegationView, parseResultHeader } from "../../space/agents/delegation-view.ts";
import type { RunSource } from "../../space/agents/run-source.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { type AgentInfo, type AppInfo, getJson, peerApi } from "../api.ts";
import { ChatCards, cardApp } from "../ChatCards.tsx";
import { COUNT_ORDER, type DevTurn, type TurnCounts, turnChanges, turnCounts, turnDuration } from "../develop/develop-turns.ts";
import type { SessionView } from "../develop/develop-api.ts";
import type { RewindRecord } from "../develop/develop-rewind-api.ts";
import { inSession, sessionPath } from "../develop/develop-rules.ts";
import { RewindMarker, placeMarkers } from "../develop/DevelopRewind.tsx";
import type { Answer } from "../develop/transcript/ApprovalCard.tsx";
import { TranscriptContext, noop, type TranscriptActions, useKeepPlace } from "../develop/transcript/context.ts";
import Markdown, { CopyButton } from "../develop/transcript/Markdown.tsx";
import { PlusMinus } from "../develop/transcript/Row.tsx";
import { CompactDivider, StepList } from "../develop/transcript/Steps.tsx";
import { PersonMessage, TurnFooter, useNow } from "../develop/transcript/Turn.tsx";
import { fmtDuration } from "../format.ts";
import { Glyph } from "../Glyph.tsx";
import { type Key, useLang } from "../i18n.ts";
import { scrollBehavior } from "../motion.ts";
import { Loading } from "../States.tsx";
import { useShell } from "./context.ts";
import ShowCard from "./ShowCard.tsx";
import TurnFailure, { type FailureActs } from "./TurnFailure.tsx";
import { errorSaid, repeatsError, sourceOf } from "./failure-words.ts";
import { AppOffer, Ask, Child, Result, StateMark } from "./TalkBlocks.tsx";
import type { Live } from "./talk-live.ts";
import { type Reach, askFile } from "./talk-state.ts";
import { type LaidTurn, cleanFor, deniedTools, isTurnOf, layTurns, personText, placeChildren, refusedCalls, stepAbout, touchedApps } from "./talk-turns.ts";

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

/** "Read 3 files, ran a command, 48s": what a turn did, in words. */
export function useWorkWords(laid: LaidTurn): string {
  const { t, lang } = useLang();
  const { turn, work } = laid;
  const refused = refusedCalls(work);
  const counts = turnCounts(work.filter((s) => !refused.some((r) => r === s)));
  const did = COUNT_ORDER.filter((k) => counts[k] > 0).map((k) => t(COUNT_KEY[k][counts[k] === 1 ? 0 : 1], { n: counts[k] }));
  // Nothing but helpers sent out: say that, not that it thought.
  const sent = laid.blocks.filter((b) => b.kind === "child").length;
  if (!did.length && sent) did.push(t(COUNT_KEY.agents[sent === 1 ? 0 : 1], { n: sent }));
  if (refused.length) did.push(t(refused.length === 1 ? "talk.refused1" : "talk.refused", { n: refused.length }));
  const ms = turnDuration(turn);
  const head = turn.end === "interrupted" ? [t("talk.stopped")] : turn.end === "failed" ? [t("talk.failed")] : did.length ? [] : [t("talk.thought")];
  const words = [...head, ...did, ...(ms !== undefined && ms >= 1000 ? [fmtDuration(ms, lang)] : [])].join(t("talk.sep"));
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function WorkLine({ laid, onAnswer, link }: { laid: LaidTurn; onAnswer?: Answer; link: Live["link"] }) {
  const { t, lang } = useLang();
  const { turn, work } = laid;
  const running = turn.end === "running";
  const [open, setOpen] = useState(false);
  const keep = useKeepPlace<HTMLButtonElement>(open);
  const now = useNow(running);
  // While it asks, the question says what is going on; the line is only the way to what was done before.
  const waits = laid.blocks.some((b) => b.kind === "ask");
  const words = useWorkWords(waits ? { ...laid, work: work.filter((s) => s.kind !== "tool" || s.state !== "running") } : laid);
  if (waits ? !work.some((s) => s.kind !== "tool" || s.state !== "running") : !running && !work.length && turn.end === "done") return null;
  const time = running && turn.startedAt !== undefined && now - turn.startedAt >= 1000 ? fmtDuration(now - turn.startedAt, lang) : "";
  const doing = link === "retrying" ? t("talk.retrying") : stepAbout(work.findLast((s) => s.kind === "tool" && s.state === "running")) || t("talk.working");
  return (
    <div className={`tk-work ${turn.end}`}>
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
  onAnswer?: Answer;
  /** Go back to before this message (a Develop session). */
  onRewind?: (turn: DevTurn) => void;
  /** Open the turn's changes beside the conversation (a Develop session). */
  onChanges?: () => void;
  /** Allow what the turn was refused, and ask again. */
  onAllow?: (tools: string[]) => void;
  /** How it failed, where it did. */
  error: string;
  /** On whose account it ran, as its run recorded it. */
  source: RunSource | undefined;
  acts?: FailureActs;
};

/** Memoised: a turn of the history keeps its identity, so a word that comes draws the running one only. */
const Turn = memo(function Turn({ laid, view, agent, apps, kids, delegations, offers, last, link, onAnswer, onRewind, onChanges, onAllow, error: told, source, acts }: TurnProps) {
  const { t, lang } = useLang();
  const { turn } = laid;
  const running = turn.end === "running";
  const error = told || (running ? "" : errorSaid(laid.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n\n")));
  // Claude Code writes its error as its answer too: it is told once, below.
  const blocks = running || !error ? laid.blocks : laid.blocks.filter((b) => b.kind !== "text" || !repeatsError(b.text, error));
  const said = personText(turn);
  const reply = blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n\n");
  const files = running ? [] : turnChanges(turn);
  const denied = last && onAllow ? deniedTools(turn) : [];
  return (
    <div className={`tk-turn${last ? " last" : ""}`} data-turn={turn.id}>
      {said !== null && (parseResultHeader(said) ? <Result text={said} /> : <PersonMessage text={said} images={turn.images} extra={onRewind && turn.uuid ? <button type="button" className="develop-copy" title={t("develop.rw.hereHint")} onClick={() => onRewind(turn)}>{t("develop.rw.here")}</button> : null} />)}
      <div className="tk-answer">
        <WorkLine laid={laid} onAnswer={onAnswer} link={link} />
        {blocks.map((b) => {
          switch (b.kind) {
            case "text":
              return <Markdown key={b.id} text={b.text} live={b.live} />;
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
              return parseResultHeader(b.text) ? <Result key={b.id} text={b.text} /> : <PersonMessage key={b.id} text={b.text} />;
            case "compact":
              return <CompactDivider key={b.id} step={b.step} />;
          }
        })}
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
        {!running && reply && (
          <div className="tk-after">
            <CopyButton text={reply} label={t("develop.t.copy")} />
            <TurnFooter turn={turn} />
          </div>
        )}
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

/** Stay at the newest content while the person is there; scrolled up, nothing moves and a button leads back. */
function useFollow(key: string) {
  const box = useRef<HTMLDivElement>(null);
  const col = useRef<HTMLDivElement>(null);
  const near = useRef(true);
  const [away, setAway] = useState(false);
  useEffect(() => {
    near.current = true;
    setAway(false);
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [key]);
  useEffect(() => {
    const el = box.current;
    if (!el || !col.current) return;
    const onScroll = () => {
      near.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      setAway(!near.current);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const grown = new ResizeObserver(() => {
      if (near.current) el.scrollTop = el.scrollHeight;
    });
    grown.observe(col.current);
    grown.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      grown.disconnect();
    };
  }, []);
  const toEnd = (smooth = true) => {
    near.current = true;
    box.current?.scrollTo({ top: box.current.scrollHeight, behavior: smooth ? scrollBehavior() : "instant" });
  };
  return { box, col, away, toEnd };
}

const NONE: ConversationView[] = [];
const NO_APPS: AppInfo[] = [];

export default function TalkTranscript({ view, reach, session, talk, agent, onAnswer, onAllow, onModel, onAgain, onRewind, rewinds, reveal, onRevealed, sent, children: after }: {
  view: ConversationView;
  reach: Reach;
  session: SessionView | null;
  talk: Live;
  agent: AgentInfo | undefined;
  onAnswer: Answer;
  onAllow: (tools: string[]) => void;
  /** Open the model menu. */
  onModel: () => void;
  /** Send a turn's message again. */
  onAgain: (turn: DevTurn) => void;
  onRewind?: (turn: DevTurn) => void;
  rewinds?: RewindRecord[];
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
  const { box, col, away, toEnd } = useFollow(view.id);
  const { history, live } = talk;
  // A Develop session's files and changes open beside the conversation.
  const code = session && view.ref !== null ? view.ref : null;
  const openTab = useRef(shell.openTab);
  openTab.current = shell.openTab;
  const cwd = session?.cwd ?? "";
  const actions = useMemo<TranscriptActions>(() => ({
    cwd,
    onOpenFile: code === null ? noop : (path, line) => {
      askFile(code, sessionPath(cwd, path), line);
      openTab.current({ kind: "files", session: code });
    },
    onReview: code === null ? noop : () => openTab.current({ kind: "changes", session: code }),
    md: {
      ...(reach.sid ? { localImage: (path) => `${reach.base}/sessions/${encodeURIComponent(reach.sid!)}/image?path=${encodeURIComponent(path)}` } : {}),
      ...(code === null ? {} : { opensFile: (path) => inSession(cwd, path) }),
    },
  }), [cwd, code, reach.base, reach.sid]);
  const clean = useMemo(() => cleanFor(view.agent), [view.agent]);
  const all = useMemo(() => [...(history ?? []), ...(live ? [live] : [])], [history, live]);
  const past = useMemo(() => layTurns(history ?? [], clean), [history, clean]);
  // The running turn is laid apart, so a word that comes leaves the turns above as they are.
  const now = useMemo(() => (live ? layTurns([live], clean)[0]! : null), [live, clean]);
  const shownNow = new Set(now?.blocks.flatMap((b) => (b.kind === "show" ? [b.id] : [])));
  const laid = shownNow.size ? past.map((l) => (l.blocks.some((b) => shownNow.has(b.id)) ? { ...l, blocks: l.blocks.filter((b) => !shownNow.has(b.id)) } : l)) : past;
  const unread = [...past, ...(now ? [now] : [])].flatMap((l) => l.blocks.flatMap((b) => (b.kind === "child" && !b.view ? [b.delegation] : [])));
  const delegations = useDelegations(unread, !view.machine);
  const born = shell.conversations.filter((c) => c.parentId === view.id && !c.archived);
  const named = new Set([...past, ...(now ? [now] : [])].flatMap((l) => l.blocks.flatMap((b) => {
    const to = b.kind === "child" ? (b.view ?? delegations.known.get(b.delegation))?.to : undefined;
    return [to?.session, to?.runId].flatMap((x) => x ?? []);
  })));
  const placed = delegations.all && born.length ? placeChildren(born, named, all) : new Map<string, ConversationView[]>();
  // An app is offered under the newest turn that touched it, unless a card of the conversation shows it already.
  const carded = new Set([...past, ...(now ? [now] : [])].flatMap((l) => l.blocks.flatMap((b) => (b.kind === "show" && b.show.kind === "app" ? [b.show.id] : []))));
  const offers = new Map<string, AppInfo[]>();
  const offered = new Set<string>();
  for (const x of all.toReversed()) {
    if (x.end === "running") continue;
    const mine = touchedApps(x, shell.apps, view.machine).filter((a) => !offered.has(a.id) && !carded.has(a.name));
    mine.forEach((a) => offered.add(a.id));
    if (mine.length) offers.set(x.id, mine);
  }
  const markers = useMemo(() => placeMarkers(history ?? [], rewinds), [history, rewinds]);
  const newest = live ?? history?.at(-1);
  const handlers = useRef({ onAnswer, onAllow, onRewind, onModel, onAgain, newest });
  handlers.current = { onAnswer, onAllow, onRewind, onModel, onAgain, newest };
  const stable = useMemo(() => ({
    answer: ((...a) => handlers.current.onAnswer(...a)) satisfies Answer as Answer,
    allow: (tools: string[]) => handlers.current.onAllow(tools),
    rewind: (turn: DevTurn) => handlers.current.onRewind?.(turn),
    acts: { onModel: () => handlers.current.onModel(), onRetry: () => handlers.current.newest && handlers.current.onAgain(handlers.current.newest) } satisfies FailureActs,
    changes: () => code !== null && openTab.current({ kind: "changes", session: code }),
  }), [code]);
  useEffect(() => {
    if (sent) toEnd();
  }, [sent]);
  useEffect(() => {
    if (!reveal || !history) return;
    const el = [...(col.current?.querySelectorAll<HTMLElement>("[data-turn]") ?? [])].find((x) => x.dataset.turn === reveal);
    if (el) {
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
  const row = (l: LaidTurn, last: boolean) => (
    <Turn key={l.turn.id} laid={l} view={view} agent={agent} apps={shell.apps} kids={placed.get(l.turn.id) ?? NONE} delegations={delegations.known} offers={offers.get(l.turn.id) ?? NO_APPS} last={last} link={l === now ? talk.link : "ok"} source={l.turn.run?.source ?? (last ? failure?.source : undefined)}
      error={l.turn.error || (last && l.turn.end !== "running" ? (failure?.error ?? "") : "")} acts={acts}
      {...(l === now ? { onAnswer: stable.answer } : { onAllow: stable.allow })}
      {...(onRewind && !live ? { onRewind: stable.rewind } : {})} {...(code !== null ? { onChanges: stable.changes } : {})} />
  );
  return (
    <TranscriptContext.Provider value={actions}>
      <div className="tk-scrollwrap">
        <div className="develop-scroll tk-scroll" ref={box}>
          <div className="tk-col" ref={col}>
            {history === null && <Loading />}
            {talk.error && !all.length && !talk.running && <p className="tk-note" role="alert">{t("talk.noHistory", { error: talk.error })}</p>}
            {laid.map((l, i) => (
              <div key={l.turn.id} className="tk-row">
                {markers.get(l.turn.id)?.map((r) => <RewindMarker key={r.id} record={r} here={r.turnUuid === l.turn.uuid} />)}
                {row(l, !live && i === laid.length - 1)}
              </div>
            ))}
            {markers.get("end")?.map((r) => <RewindMarker key={r.id} record={r} here={false} />)}
            {now && row(now, true)}
            {after}
          </div>
        </div>
        {away && <button type="button" className="tk-latest" onClick={() => toEnd()}><Glyph name="down" size={12} weight={1.6} /> {t("talk.latest")}</button>}
      </div>
    </TranscriptContext.Provider>
  );
}
