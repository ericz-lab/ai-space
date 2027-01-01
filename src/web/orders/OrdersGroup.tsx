import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { mdHtml } from "../chat-markdown.ts";
import { Glyph } from "../Glyph.tsx";
import { useGrow } from "../grow.ts";
import { tellBox } from "../narrow.ts";
import { FullMark, RunSteps, useScrollToWaiting } from "../ChatWork.tsx";
import { answerJson, sendJson } from "../api.ts";
import { type Key, useLang } from "../i18n.ts";
import { Avatar, StatusGlyph } from "../OrdersBits.tsx";
import { ConfirmButton } from "../Controls.tsx";
import { Loading } from "../States.tsx";
import { OrdersHead, OrdersScroll, type HeadActions } from "./OrdersConversation.tsx";
import { RailCard, useFolded } from "./OrdersRail.tsx";
import { type GroupMemberStatus, type GroupMessageView, type GroupView, type Glyphish, type Member, DIRECTOR_AGENT, TOPIC_GLYPH, groupMemberName, insertMention, liveWords, machineOf, mentionOptions, mentionQuery, nameIn, speakerName, stepLine } from "../orders-rules.ts";
import { dateTime, relTime } from "../format.ts";
import { chatHref } from "../panel-link.ts";
import { AnswerLost, SameAgain } from "../send-once.ts";
import { IconButton } from "../Window.tsx";
import { imeKey } from "../ime-keys.ts";
import { type LiveRun, agentPath, postAnswer } from "../run-follow.ts";

/**
 * Groups in the Orders window (docs/orders.md#groups): the person and several team members in one
 * conversation. The centre draws it with the topic's components: the person's words on the right, each
 * member's reply under its monogram and name, the running turn's steps (approvals and questions
 * answered here, Stop), who is up next and a held hand-over as quiet lines; the box names members with
 * `@` (a list at the caret). The rail lists the members with what each does now (lead, make lead, open
 * its chat, remove, add) and the group's own facts (rename, archive). New group is a short form in the
 * centre. Data in, changes through the routes; the window fetches and follows.
 */

const STATE_KEY = { working: "orders.working", "needs-you": "orders.needsYou", done: "orders.done", failed: "orders.failed" } as const;
const STATUS_GLYPH: Record<GroupMemberStatus, Glyphish> = { idle: "idle", queued: "idle", working: "working", waiting: "needs" };
const STATUS_KEY: Record<GroupMemberStatus, Key> = { idle: "orders.group.status.idle", queued: "orders.group.status.queued", working: "orders.group.status.working", waiting: "orders.group.status.waiting" };

/** The title bar's facts: state, title, the members' monograms. */
export function GroupFacts({ group }: { group: GroupView }) {
  const { lang, t } = useLang();
  return (
    <>
      {group.messages > 0 && group.state !== "working" && <StatusGlyph kind={TOPIC_GLYPH[group.state]} />}
      <span className="orders-title" title={group.title}>{group.title}</span>
      {/* A group nobody has written in yet is not "done". */}
      {group.messages > 0 && <span className={`orders-state ${group.state}`}>{t(STATE_KEY[group.state])}</span>}
      <span className="orders-head-facts" title={group.members.map((m) => groupMemberName(lang, m)).join(", ")}>
        <span className="orders-ava-stack" aria-label={t("orders.group.count", { n: group.members.length })}>
          {group.members.slice(0, 5).map((m) => <Avatar key={m.role} name={groupMemberName(lang, m)} size="sm" />)}
        </span>
      </span>
    </>
  );
}

/** A member's reply: its monogram and name above, the words under. */
function MemberSays({ name, at, note, children }: { name: string; at?: string; note?: string; children: ReactNode }) {
  const { lang } = useLang();
  return (
    <div className="orders-said">
      <div className="orders-speaker">
        <Avatar name={name} size="sm" />
        <b>{name}</b>
        {note && <small>{note}</small>}
        {at && <time dateTime={at} title={dateTime(at, lang)}>{relTime(at, lang)}</time>}
      </div>
      {children}
    </div>
  );
}

/**
 * A group's conversation: what it waits on, every row in the order it was said, the running turn
 * followed (its steps, approvals and questions answered on that member's run, Stop stopping the
 * group), who is up next. Never blank: an empty group says how to start.
 */
export function GroupCentre({ group, messages, run, stopping, onStop, err, focusAt, head, composer }: {
  group: GroupView;
  messages: GroupMessageView[] | null;
  /** The running member's turn, followed. */
  run: LiveRun;
  stopping: boolean;
  onStop: () => void;
  err: string;
  focusAt: number | null;
  head: HeadActions;
  composer: ReactNode;
}) {
  const { lang, t } = useLang();
  const root = useRef<HTMLDivElement>(null);
  useScrollToWaiting(root, focusAt, group.state === "needs-you" || !!group.asking?.length);
  const name = (role: string) => speakerName(lang, group.members, role);
  const byId = new Map((messages ?? []).map((m) => [m.id, m]));
  const runningMember = group.members.find((m) => m.runId);
  const waits = run.steps.some((s) => s.kind === "approval" && s.state === "waiting");
  const step = run.live ? stepLine(run.steps) : "";
  const handedBy = (m: GroupMessageView) => {
    const cause = m.trigger === "agent" && m.cause !== undefined ? byId.get(m.cause) : undefined;
    return cause ? t("orders.group.handedBy", { name: name(cause.speaker) }) : undefined;
  };
  const row = (m: GroupMessageView) => {
    if (m.speaker === "person") return <div key={m.id} dir="auto" className="orders-msg person">{m.text}</div>;
    if (m.status === "held") {
      const from = m.cause !== undefined ? byId.get(m.cause)?.speaker ?? "" : "";
      return <p key={m.id} className="orders-quiet orders-held" role="status"><StatusGlyph kind="needs" /> {t("orders.group.held", { from: name(from), to: name(m.text), n: 4 })}</p>;
    }
    if (m.status === "pending") return <p key={m.id} className="orders-live-line quiet"><StatusGlyph kind="idle" /><span>{t("orders.group.next", { name: name(m.speaker) })}</span></p>;
    if (m.status === "running") {
      const member = group.members.find((x) => x.role === m.speaker);
      const base = member ? agentPath(member.agent) : null;
      return (
        <MemberSays key={m.id} name={name(m.speaker)} note={handedBy(m)}>
          <div className="msg ai orders-ai">
            {run.live && runningMember?.role === m.speaker && base && m.runId ? (
              <RunSteps steps={run.steps} live={run.live} text={liveWords} onAnswer={(rid, decision, answers, scope) => postAnswer(base, m.runId!, rid, decision, answers, scope).then((e) => (e === null ? null : t("chat.approval.failed", { error: e })))} />
            ) : null}
            <div className="orders-live-foot">
              <span className="orders-live-line">
                <StatusGlyph kind={waits ? "needs" : "working"} />
                <span>{t(waits ? "orders.leadWaits" : "orders.leadWorking", { name: name(m.speaker) })}</span>
                {step && !waits && <span className="orders-live-step">{step}</span>}
              </span>
              <button type="button" className="btn2 sm orders-stop-pill" disabled={stopping} onClick={onStop}>
                <Glyph name="stop" size={11} /> {t(stopping ? "chat.stopping" : "orders.stop")}
              </button>
            </div>
          </div>
        </MemberSays>
      );
    }
    if (m.status === "error") return <MemberSays key={m.id} name={name(m.speaker)} at={m.endedAt} note={handedBy(m)}><p className="orders-quiet orders-failed">{t("orders.group.failedTurn", { name: name(m.speaker), error: m.error ?? "" })}</p></MemberSays>;
    return (
      <MemberSays key={m.id} name={name(m.speaker)} at={m.endedAt} note={handedBy(m)}>
        {m.text.trim() ? <div className="msg ai orders-ai"><div className="md" dangerouslySetInnerHTML={{ __html: mdHtml(m.text) }} /></div> : null}
        {m.status === "stopped" && <p className="orders-quiet">{t("orders.stoppedHere")}</p>}
      </MemberSays>
    );
  };
  return (
    <>
      <OrdersHead {...head}>
        <GroupFacts group={group} />
      </OrdersHead>
      <OrdersScroll resetKey={`group:${group.id}`} colRef={root}>
        {err && <p className="orders-err" role="alert">{err}</p>}
        {group.asking?.length && !(run.live && waits) ? (
          <div className="orders-asking" role="status">
            <StatusGlyph kind="needs" />
            <div>{group.asking.map((a, i) => <p key={i}>{a}</p>)}</div>
          </div>
        ) : null}
        {messages === null && <Loading />}
        {messages !== null && !messages.length && <p className="orders-quiet orders-group-empty">{t("orders.group.empty")}</p>}
        {(messages ?? []).filter((m) => m.status !== "cancelled").map(row)}
      </OrdersScroll>
      {composer}
    </>
  );
}

/**
 * The group's message box: the words, `@` listing the members (and everyone) at the caret, Send; while
 * a turn runs and the box is empty, Stop. The same box as the topic's, without its pills: each member
 * works with its own team setting.
 */
export function GroupComposer({ group, onSent, running, inputRef, initialText, initialCaret }: {
  group: GroupView;
  onSent: () => void;
  running?: { onStop: () => void; stopping: boolean } | null;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  /** Static renders (tests): the words, and the caret (the `@` list open at it). */
  initialText?: string;
  initialCaret?: number;
}) {
  const { lang, t } = useLang();
  const [text, setText] = useState(initialText ?? "");
  const [caret, setCaret] = useState(initialCaret ?? 0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const own = useRef<HTMLTextAreaElement>(null);
  useGrow(own, text || t("orders.group.placeholder"));
  const posts = useRef(new SameAgain());
  useEffect(() => { setText(""); setErr(""); }, [group.id]);
  const at = dismissed === text ? null : mentionQuery(text, caret);
  const options = at ? mentionOptions(group.members, at.typed, lang) : [];
  const listOpen = options.length > 0;
  useEffect(() => setActive(0), [at?.start, at?.typed]);
  const lead = group.members.find((m) => m.lead);
  const pick = (i: number) => {
    const o = options[Math.min(i, options.length - 1)];
    if (!o || !at) return;
    const next = insertMention(text, at, o.insert);
    setText(next.text);
    setCaret(next.caret);
    requestAnimationFrame(() => {
      own.current?.focus();
      own.current?.setSelectionRange(next.caret, next.caret);
    });
  };
  const send = async () => {
    const words = text.trim();
    if (!words || busy) return;
    setBusy(true);
    try {
      await answerJson(await posts.current.send(`/api/orders/groups/${group.id}/messages`, { text: words }));
      setText((now) => (now === text ? "" : now));
      setErr("");
      onSent();
    } catch (e) {
      setErr(e instanceof AnswerLost ? t("orders.answerLost") : String((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (imeKey(e)) return;
    if (listOpen) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((a) => (a + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(active);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setDismissed(text);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };
  if (group.archived)
    return (
      <div className="orders-compose orders-ended">
        <p>{t("orders.group.archived")}</p>
      </div>
    );
  const showStop = !!running && !text.trim();
  return (
    <div className="orders-compose">
      <div ref={tellBox} className={`composer orders-composer${running ? " running" : ""}`}>
        {listOpen && (
          <div className="orders-slash" role="listbox" aria-label={t("orders.group.members")}>
            {options.map((o, i) => (
              <button key={o.key} type="button" role="option" aria-selected={i === active} className={`orders-slash-opt${i === active ? " on" : ""}`} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(i)}>
                {o.all ? <span className="orders-ava sm" aria-hidden="true"><Glyph name="group" size={11} /></span> : <Avatar name={o.name} size="sm" />}
                <span>{o.name}</span>
                <small>{o.hint}</small>
              </button>
            ))}
          </div>
        )}
        <textarea
          dir="auto"
          ref={(el) => {
            (own as { current: HTMLTextAreaElement | null }).current = el;
            if (inputRef) (inputRef as { current: HTMLTextAreaElement | null }).current = el;
          }}
          rows={1}
          value={text}
          placeholder={t("orders.group.placeholder")}
          aria-label={t("orders.group.label")}
          aria-autocomplete="list"
          aria-expanded={listOpen}
          onChange={(e) => { setText(e.target.value); setCaret(e.target.selectionStart ?? e.target.value.length); }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={onKeyDown}
        />
        <div className="orders-composer-bar">
          <div className="orders-composer-tools">
            <button type="button" className="orders-pill" title={t("orders.group.hint", { lead: lead ? groupMemberName(lang, lead) : "" })} onClick={() => { const next = `${text}${text && !/\s$/.test(text) ? " " : ""}@`; setText(next); setCaret(next.length); setDismissed(null); requestAnimationFrame(() => { own.current?.focus(); own.current?.setSelectionRange(next.length, next.length); }); }}>
              <Glyph name="group" size={13} />
              <span className="orders-pill-text">@</span>
            </button>
          </div>
          <div className="orders-composer-send">
            {showStop ? (
              <button type="button" className="chat-send orders-stop" title={t("orders.stop")} aria-label={t("orders.stop")} disabled={running!.stopping} onClick={running!.onStop}>
                <Glyph name="stop" size={14} />
              </button>
            ) : (
              <button type="button" className="chat-send" title={t("orders.send")} aria-label={t("orders.send")} disabled={!text.trim() || busy} onClick={() => void send()}>
                <Glyph name="send" size={16} weight={1.6} />
              </button>
            )}
          </div>
        </div>
      </div>
      <p className="orders-hint">{t("orders.group.hint", { lead: lead ? groupMemberName(lang, lead) : "" })}</p>
      {err && <p className="orders-err" role="alert">{err}</p>}
    </div>
  );
}

/** The team members a group may take: enabled ones on this Space. */
export const groupable = (team: Member[]) => team.filter((m) => m.enabled && !machineOf(m.agent));

/**
 * The group's rail: Members (each with its status now, the lead marked, Make lead, Open in chat,
 * Remove on a second click; Add from the team) and Group (lead, count, permissions note; Rename, Archive).
 */
export function GroupRail({ group, team, act, err, onHide, renameAt }: { group: GroupView; team: Member[]; act: (p: Promise<unknown>) => void; err: string; onHide: () => void; renameAt?: number }) {
  const { lang, t } = useLang();
  const [folded, fold] = useFolded();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [adding, setAdding] = useState("");
  const [lastRename, setLastRename] = useState(renameAt);
  if (renameAt !== lastRename) {
    setLastRename(renameAt);
    if (renameAt) setRenaming(group.title);
  }
  const patch = (body: Record<string, unknown>) => act(sendJson("PATCH", `/api/orders/groups/${group.id}`, body));
  const rename = () => {
    if (renaming?.trim() && renaming.trim() !== group.title) patch({ title: renaming.trim() });
    setRenaming(null);
  };
  const canRemove = group.members.length > 2;
  const offered = groupable(team).filter((m) => !group.members.some((g) => g.role === m.role));
  const lead = group.members.find((m) => m.lead);
  return (
    <>
      <div className="orders-rail-head">
        <IconButton icon="back" label={t("common.back")} className="orders-rail-back" onClick={onHide} />
        <b>{t("orders.info")}</b>
      </div>
      <div className="orders-rail-body">
        {err && <p className="orders-err" role="alert">{err}</p>}
        <RailCard id="members" title={t("orders.group.members")} count={group.members.length} folded={folded.includes("members")} onFold={() => fold("members")}>
          {group.members.map((m) => {
            const name = groupMemberName(lang, m);
            return (
              <div key={m.role} className={`orders-gmember ${m.status}`}>
                <div className="orders-card-head">
                  <Avatar name={name} size="sm" />
                  <strong title={`${name} · ${m.agent}`}>{name}</strong>
                  {m.lead && <span className="task-badge">{t("orders.group.lead")}</span>}
                  {m.permission === "full" && <FullMark />}
                  <span className="orders-card-state">
                    <StatusGlyph kind={STATUS_GLYPH[m.status]} label={t(STATUS_KEY[m.status])} still={m.status === "working"} />
                    {t(STATUS_KEY[m.status])}
                  </span>
                </div>
                <small className="orders-member-agent">@{m.role} · {m.agent}{m.missing ? ` · ${t("orders.group.missing")}` : ""}</small>
                <div className="orders-order-actions">
                  {!m.lead && <button type="button" className="btn2 sm" onClick={() => patch({ lead: m.role })}>{t("orders.group.makeLead")}</button>}
                  {m.sessionId && (
                    <a className="btn2 sm" href={chatHref(m.agent, m.sessionId)} target="_blank" rel="noopener noreferrer">
                      {t("orders.openChat")} <Glyph name="popout" size={11} />
                    </a>
                  )}
                  <ConfirmButton label={t("orders.team.remove")} ask={t("orders.team.removeAsk")} disabled={!canRemove || m.status === "working" || m.status === "waiting"} title={canRemove ? undefined : t("orders.group.minMembers")} onConfirm={() => patch({ remove: [m.role] })} />
                </div>
              </div>
            );
          })}
          {offered.length > 0 && (
            <div className="orders-gadd">
              <select className="setselect" value={adding} aria-label={t("orders.group.add")} onChange={(e) => setAdding(e.target.value)}>
                <option value="">{t("orders.group.pick")}</option>
                {offered.map((m) => <option key={m.role} value={m.role}>{nameIn(lang, m)} · @{m.role}</option>)}
              </select>
              <button type="button" className="btn2 sm" disabled={!adding} onClick={() => { patch({ add: [adding] }); setAdding(""); }}>{t("orders.group.addButton")}</button>
            </div>
          )}
        </RailCard>
        <RailCard id="group" title={t("orders.group.info")} folded={folded.includes("group")} onFold={() => fold("group")}>
          <dl className="orders-facts">
            <dt>{t("orders.group.lead")}</dt>
            <dd>{lead ? <><Avatar name={groupMemberName(lang, lead)} size="sm" /> {groupMemberName(lang, lead)}</> : "—"}</dd>
            <dt>{t("orders.group.members")}</dt>
            <dd>{t("orders.group.count", { n: group.members.length })}</dd>
          </dl>
          <p className="task-desc">{t("orders.group.leadHint")} {t("orders.group.permNote")}</p>
          <div className="orders-order-actions">
            {renaming === null ? (
              <button type="button" className="btn2 sm" onClick={() => setRenaming(group.title)}>{t("orders.rename")}</button>
            ) : (
              <input className="field sm orders-rename" autoFocus value={renaming} aria-label={t("orders.rename")} onChange={(e) => setRenaming(e.target.value)} onBlur={rename} onKeyDown={(e) => { if (imeKey(e)) return; if (e.key === "Enter") rename(); if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setRenaming(null); } }} />
            )}
            <button type="button" className="btn2 sm" onClick={() => patch({ archived: !group.archived })}>{t(group.archived ? "orders.unarchive" : "orders.archive")}</button>
          </div>
        </RailCard>
      </div>
    </>
  );
}

/**
 * New group: a name, two or more members picked from the team (the Director and the members on this
 * Space), and the lead (the Director when picked, else the first); Create opens it.
 */
export function NewGroupCentre({ head, team, onCreated, initialPicked = [] }: { head: HeadActions; team: Member[]; onCreated: (id: number) => void; initialPicked?: string[] }) {
  const { lang, t } = useLang();
  const [title, setTitle] = useState("");
  const [picked, setPicked] = useState<string[]>(initialPicked);
  const [lead, setLead] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const offered = groupable(team);
  const toggle = (role: string) => setPicked((p) => (p.includes(role) ? p.filter((r) => r !== role) : [...p, role]));
  const defaultLead = picked.includes("director") ? "director" : picked[0] ?? "";
  const leadNow = picked.includes(lead) ? lead : defaultLead;
  const create = async () => {
    if (!title.trim() || picked.length < 2 || busy) return;
    setBusy(true);
    try {
      const r = await sendJson<{ group: GroupView }>("POST", "/api/orders/groups", { title: title.trim(), members: picked, ...(leadNow ? { lead: leadNow } : {}) });
      setErr("");
      onCreated(r.group.id);
    } catch (e) {
      setErr(String((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <OrdersHead {...head}>
        <span className="orders-title">{t("orders.newGroup")}</span>
      </OrdersHead>
      <div className="orders-scroll">
        <div className="orders-col">
          <p className="orders-hero-blurb orders-group-blurb">{t("orders.group.blurb")}</p>
          <div className="orders-settings orders-newgroup">
            <label>
              <span>{t("orders.group.name")}</span>
              <input className="field sm" value={title} placeholder={t("orders.group.nameHint")} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !imeKey(e) && void create()} />
            </label>
            <div className="orders-newgroup-members" role="group" aria-label={t("orders.group.members")}>
              <span>{t("orders.group.members")}</span>
              <div className="orders-hero-team">
                {offered.map((m) => {
                  const on = picked.includes(m.role);
                  return (
                    <button key={m.role} type="button" className={`orders-hero-to${on ? " on" : ""}`} aria-pressed={on} onClick={() => toggle(m.role)}>
                      <Avatar name={nameIn(lang, m)} size="sm" />
                      <span>{nameIn(lang, m)}</span>
                      {on && <Glyph name="check" size={12} weight={1.8} />}
                    </button>
                  );
                })}
              </div>
              <small className="task-desc">{t("orders.group.membersHint")}</small>
            </div>
            <label>
              <span>{t("orders.group.lead")}</span>
              <select className="setselect" value={leadNow} disabled={picked.length === 0} onChange={(e) => setLead(e.target.value)}>
                {picked.map((r) => {
                  const m = team.find((x) => x.role === r);
                  return <option key={r} value={r}>{m ? nameIn(lang, m) : r}{m?.agent === DIRECTOR_AGENT ? "" : ` · @${r}`}</option>;
                })}
              </select>
            </label>
            <small className="task-desc">{t("orders.group.leadHint")} {t("orders.group.permNote")}</small>
            <div className="orders-order-actions">
              <button type="button" className="btn2 primary" disabled={busy || !title.trim() || picked.length < 2} onClick={() => void create()}>
                <Glyph name="plus" size={13} weight={1.6} /> {t("orders.group.create")}
              </button>
            </div>
            {err && <p className="orders-err" role="alert">{err}</p>}
          </div>
        </div>
      </div>
    </>
  );
}
