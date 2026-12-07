import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { DelegationView } from "../space/agents/delegation-view.ts";
import { FullMark } from "./ChatWork.tsx";
import { type ModelChoice, getJson, sendJson } from "./api.ts";
import { useLang } from "./i18n.ts";
import { DelegationCentre, NewCentre, OrdersHead, TopicCentre, type HeadActions, type ModelsView } from "./OrdersConversation.tsx";
import OrdersList from "./OrdersList.tsx";
import OrdersRail from "./OrdersRail.tsx";
import { type ImportedTranscript, type Message, type OrderView, type Selection, type TopicView, defaultTopic, resolveSelection } from "./orders-rules.ts";
import { usePage } from "./page-context.ts";
import { pollWhileVisible } from "./poll.ts";
import { stopRunAt, useLiveRun } from "./run-follow.ts";

// Orders window (docs/orders.md#the-page): every order the person gave, by topic, laid out as a chat app.
// - Left (OrdersList.tsx): New order, the topics grouped needs you / working / ended with each one's
//   running delegations nested under it, the Open / Archived switch and Settings.
// - Centre (OrdersConversation.tsx): the open topic's conversation with the Director, its running turn
//   followed (steps, approvals, questions, Stop), and a box pinned at the bottom that sends a follow-up;
//   or one delegation followed, with a box that adds a line to the delegate's own run; or a new order.
// - Right (OrdersRail.tsx): the open topic's delegations, its orders with their actions, the topic's actions.
// - Settings (below) replace the centre and the rail: the sorting look-back, where "needs you" goes, the team.
// Three columns on a wide window, the rail over the centre on a narrower one, one pane at a time on a
// phone (container queries on the window). The list refreshes every 5 s while open; a deep link
// `#order=<id>` opens that order's topic (or its delegation that waits) on what waits for the person.

export { liveWords, personWords } from "./orders-rules.ts";

type Settings = { topicDays: number; notify: string };
type ListView = { topics: TopicView[]; sorting: number; settings: Settings; channels: string[]; full: boolean; director?: ModelsView["director"] };
type Permission = "ask" | "edit" | "full";
type Member = { role: string; title: string; i18n?: { zh?: { title?: string } }; agent: string; summary: string; model: string | null; permission: Permission; enabled: boolean; builtin: boolean; updatedAt: string };
/** An agent a member may be; a peer's carries its machine, whether it answers, why it cannot be used, and its machine's models. */
type TeamAgent = { id: string; title: string; description: string; builtin?: boolean; peer?: string; offline?: boolean; unavailable?: string; models?: ModelChoice[] };
type TeamView = { members: Member[]; options: ModelChoice[]; permissions: Permission[]; agents: TeamAgent[] };

const PERM_KEY: Record<Permission, "orders.permAsk" | "orders.permEdit" | "orders.permFull"> = { ask: "orders.permAsk", edit: "orders.permEdit", full: "orders.permFull" };
const DIRECTOR = "space/director";
const DIRECTOR_BASE = "/api/agents/space/director";

/** The window's widths, as the container queries in styles.css draw them: one pane, list and centre with the rail over it, three columns. */
type Size = "phone" | "mid" | "wide";
const sizeOf = (width: number): Size => (width >= 1000 ? "wide" : width >= 640 ? "mid" : "phone");

/** The pane a phone-width window shows: the rail when it was opened, else what is open, else the list. */
export type Pane = "list" | "main" | "rail";

/**
 * The window's frame: the left column, the centre and, for an open topic, the rail. Which of them
 * show at a width is the stylesheet's (container queries on the window); `pane` is the one a
 * phone-width window shows, `railHidden` and `railOver` the rail's switch as a column and as an overlay.
 */
export function OrdersLayout({ winRef, pane, railHidden, railOver, side, main, rail }: { winRef?: RefObject<HTMLDivElement | null>; pane: Pane; railHidden: boolean; railOver: boolean; side: ReactNode; main: ReactNode; rail: ReactNode }) {
  const { t } = useLang();
  return (
    <div ref={winRef} className="tasks orders" role="dialog" aria-label={t("orders.title")}>
      <div className={`orders-body pane-${pane}${rail ? " has-rail" : ""}${railHidden ? " rail-hidden" : ""}${railOver ? " rail-over" : ""}`}>
        <nav className="orders-side" aria-label={t("orders.title")}>{side}</nav>
        <section className="orders-main">{main}</section>
        {rail && <aside className="orders-rail" aria-label={t("orders.info")}>{rail}</aside>}
      </div>
    </div>
  );
}

/** The open topic's orders, transcript and imported room, read again when the topic changes; `act` runs a change on it. */
function useTopicData(topic: TopicView | null, onChanged: () => void) {
  const [orders, setOrders] = useState<OrderView[] | null>(null);
  const [delegations, setDelegations] = useState<DelegationView[] | null>(null);
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [imported, setImported] = useState<ImportedTranscript | null>(null);
  const [err, setErr] = useState("");
  // Why the last change made from the rail failed, shown there.
  const [actErr, setActErr] = useState("");
  const request = useRef(0);
  const id = topic?.id ?? null;
  const load = () => {
    if (!topic) return;
    const mine = ++request.current;
    getJson<{ orders: OrderView[]; topic?: TopicView; delegations?: DelegationView[]; transcript?: ImportedTranscript }>(`/api/orders/topics/${topic.id}`)
      .then((d) => { if (mine !== request.current) return; setOrders(d.orders); setDelegations(d.topic?.delegations ?? d.delegations ?? null); setImported(d.transcript ?? null); })
      .catch((e) => mine === request.current && setErr(String((e as Error).message || e)));
    if (topic.sessionId)
      getJson<{ messages: Message[] }>(`${DIRECTOR_BASE}/sessions/${encodeURIComponent(topic.sessionId)}`)
        .then((d) => mine === request.current && setMessages(d.messages))
        .catch(() => mine === request.current && setMessages([]));
    else setMessages([]);
  };
  useEffect(() => {
    setOrders(null);
    setDelegations(null);
    setMessages(null);
    setImported(null);
    setErr("");
    setActErr("");
  }, [id]);
  // Again whenever the topic changes: a turn ended, an order came in.
  useEffect(load, [id, topic?.lastActiveAt, topic?.state, topic?.sessionId]);
  const act = (p: Promise<unknown>) => p.then(() => { setActErr(""); onChanged(); load(); }).catch((e) => setActErr(String((e as Error).message || e)));
  return { orders, delegations, messages, imported, err, setErr, actErr, reload: load, act };
}

export default function Orders({ open, onClose, focus }: { open: boolean; onClose: () => void; focus?: { order: number; at: number } | null }) {
  // Shown as a page (a browser's tab of its own, or a host's page): no Escape, it is not a window over the launcher.
  const shownAs = usePage();
  const { t } = useLang();
  const [archived, setArchived] = useState(false);
  const [list, setList] = useState<ListView | null>(null);
  const [err, setErr] = useState("");
  const [sel, setSel] = useState<Selection>(null);
  // The topic a link opened, and when: its conversation (or its waiting delegation) scrolls to what waits for the person.
  const [focused, setFocused] = useState<{ topic: number; at: number } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [railHidden, setRailHidden] = useState(false);
  const [railOver, setRailOver] = useState(false);
  const [size, setSize] = useState<Size>("wide");
  const [stopping, setStopping] = useState(false);
  // The models the message box offers: the team route's options, read once per opening.
  const [options, setOptions] = useState<ModelChoice[] | null>(null);
  const win = useRef<HTMLDivElement>(null);
  // Whether this opening already chose what to show (the default topic, or a link's).
  const chosen = useRef(false);
  const request = useRef(0);

  const load = () => {
    const mine = ++request.current;
    return getJson<ListView>(`/api/orders${archived ? "?archived=1" : ""}`)
      .then((d) => {
        if (mine !== request.current) return;
        setList(d);
        setErr("");
      })
      .catch((e) => mine === request.current && setErr(String((e as Error).message || e)));
  };
  useEffect(() => {
    if (!open) {
      chosen.current = false;
      return;
    }
    setList(null);
    load();
    return pollWhileVisible(load, 5_000);
  }, [open, archived]);
  useEffect(() => {
    if (!open) return;
    getJson<{ options: ModelChoice[] }>("/api/team").then((d) => setOptions(d.options ?? [])).catch(() => setOptions(null));
  }, [open]);
  const models: ModelsView | null = options && list ? { options, director: list.director ?? { model: null, runtime: null } } : null;

  // The window's width class, for what Escape, the rail's switch and the first choice do.
  useEffect(() => {
    const el = win.current;
    if (!open || !el) return;
    const seen = new ResizeObserver(() => setSize(sizeOf(el.clientWidth)));
    seen.observe(el);
    return () => seen.disconnect();
  }, [open]);

  // A deep link names an order: open its topic (in the archive when it is archived), or the
  // topic's delegation that waits for the person, where its approval or question shows.
  useEffect(() => {
    if (!open || !focus) return;
    getJson<{ order: OrderView; topic: TopicView | null }>(`/api/orders/${focus.order}`)
      .then((d) => {
        if (!d.topic) return;
        chosen.current = true;
        setShowSettings(false);
        if (d.topic.archived !== archived) {
          setList(null);
          setArchived(d.topic.archived);
        }
        const waits = d.topic.delegations?.find((x) => x.state === "waiting");
        setSel(waits ? { kind: "delegation", topic: d.topic.id, delegation: waits.id } : { kind: "topic", topic: d.topic.id });
        setRailOver(false);
        setFocused({ topic: d.topic.id, at: focus.at });
      })
      .catch((e) => setErr(String((e as Error).message || e)));
  }, [open, focus?.at]);

  // Once per opening a wide window opens the topic that most needs the person; after that what is
  // open stays open while the list still has it.
  useEffect(() => {
    if (!list) return;
    if (!chosen.current) {
      chosen.current = true;
      const first = defaultTopic(list.topics);
      if (sel === null && first !== null && sizeOf(win.current?.clientWidth ?? 0) !== "phone") setSel({ kind: "topic", topic: first });
      return;
    }
    const next = resolveSelection(sel, list.topics);
    if (next !== sel) setSel(next);
  }, [list]);

  const topics = list?.topics ?? [];
  const topic = sel && sel.kind !== "new" ? topics.find((tp) => tp.id === sel.topic) ?? null : null;
  const data = useTopicData(topic, load);
  const shownDelegations = topic?.delegations ?? data.delegations ?? [];
  const delegation = sel?.kind === "delegation" ? shownDelegations.find((d) => d.id === sel.delegation) ?? null : null;
  // The Director's turn, followed while it runs; at its end the transcript holds it.
  const watching = !!topic?.runId && (topic.state === "working" || topic.state === "needs-you");
  const run = useLiveRun(DIRECTOR_BASE, topic?.runId ?? null, watching, () => { void load(); data.reload(); });
  useEffect(() => setStopping(false), [topic?.runId, run.live]);
  const stop = () => {
    if (!topic?.runId) return;
    setStopping(true);
    stopRunAt(DIRECTOR_BASE, topic.runId).catch((e) => { setStopping(false); data.setErr(t("chat.stopFailed", { error: (e as Error).message })); });
  };

  const hasRail = !!topic && !showSettings;
  const railOn = size === "wide" ? !railHidden : railOver;
  const toggleRail = () => (size === "wide" ? setRailHidden((h) => !h) : setRailOver((o) => !o));
  const pane: Pane = showSettings ? "main" : railOver && hasRail ? "rail" : sel ? "main" : "list";
  const select = (s: Selection) => {
    setShowSettings(false);
    setSel(s);
    if (size !== "wide") setRailOver(false);
  };

  // Escape closes the rail where it lies over the centre, then goes back to the list where the
  // centre replaced it, then closes the window.
  const onEscape = useRef(() => {});
  onEscape.current = () => {
    if (hasRail && railOver && size !== "wide") setRailOver(false);
    else if (size === "phone" && showSettings) setShowSettings(false);
    else if (size === "phone" && sel) setSel(null);
    else onClose();
  };
  useEffect(() => {
    if (!open || shownAs.page) return;
    // A menu that closed on this Escape (the message box's model) took it already.
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && onEscape.current();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  const head: HeadActions = { onBack: () => setSel(null), rail: hasRail ? { on: railOn, toggle: toggleRail } : undefined };
  const warning = list?.full ? <p className="orders-warn">{t("orders.fullWarning")}</p> : null;
  const focusAt = topic && focused?.topic === topic.id ? focused.at : null;
  const main = showSettings ? (
    <>
      <OrdersHead onBack={() => setShowSettings(false)}>
        <span className="orders-title">{t("orders.settings")}</span>
        <button type="button" className="chat-hbtn" title={t("common.close")} aria-label={t("common.close")} onClick={() => setShowSettings(false)}>
          ✕
        </button>
      </OrdersHead>
      <div className="orders-scroll">
        <div className="orders-col">{list ? <OrdersSettings settings={list.settings} channels={list.channels} onSaved={load} /> : <p className="task-note">{t("common.loading")}</p>}</div>
      </div>
    </>
  ) : topic && delegation ? (
    <DelegationCentre key={`d${delegation.id}`} topic={topic} d={delegation} focusAt={focusAt} onTopic={() => select({ kind: "topic", topic: topic.id })} onChanged={load} head={head} warning={warning} />
  ) : topic ? (
    <TopicCentre key={`t${topic.id}`} topic={topic} messages={data.messages} imported={data.imported} orders={data.orders} known={shownDelegations} run={run} stopping={stopping} onStop={stop} err={data.err} focusAt={focusAt} onSent={() => { void load(); data.reload(); }} head={head} warning={warning} models={models} onModel={(model) => sendJson("PATCH", `/api/orders/topics/${topic.id}`, { model }).then(() => void load())} />
  ) : (
    <NewCentre empty={list && !topics.length ? t(archived ? "orders.emptyArchived" : "orders.empty") : null} onSent={(id) => { if (id) select({ kind: "topic", topic: id }); void load(); }} head={head} warning={warning} models={models} />
  );

  return (
    <div className={`overlay${open ? "" : " off"}`} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <OrdersLayout
        winRef={win}
        pane={pane}
        railHidden={railHidden}
        railOver={railOver}
        side={<OrdersList topics={list?.topics ?? null} err={err} selection={sel} onSelect={select} archived={archived} onArchived={setArchived} sorting={list?.sorting ?? 0} settingsOn={showSettings} onSettings={() => setShowSettings((s) => !s)} onClose={onClose} />}
        main={main}
        rail={hasRail && topic ? <OrdersRail topic={topic} delegations={shownDelegations} orders={data.orders} picked={delegation?.id ?? null} onPick={(id) => select({ kind: "delegation", topic: topic.id, delegation: id })} act={data.act} onChanged={load} err={data.actErr} onHide={() => setRailOver(false)} /> : null}
      />
    </div>
  );
}

/** The two settings, and the team. */
function OrdersSettings({ settings, channels, onSaved }: { settings: Settings; channels: string[]; onSaved: () => void }) {
  const { t } = useLang();
  const [err, setErr] = useState("");
  const save = (body: Partial<Settings>) => sendJson("PUT", "/api/orders/settings", body).then(() => { setErr(""); onSaved(); }).catch((e) => setErr(String((e as Error).message || e)));
  return (
    <div className="orders-settings">
      <label>
        <span>{t("orders.topicDays")}</span>
        <select className="setselect" value={settings.topicDays} onChange={(e) => void save({ topicDays: Number(e.target.value) })}>
          {[1, 2, 3, 5, 7, 14, 30].map((d) => (
            <option key={d} value={d}>
              {t("orders.days", { n: d })}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>{t("orders.notify")}</span>
        <select className="setselect" value={settings.notify} onChange={(e) => void save({ notify: e.target.value })}>
          <option value="default">{t("orders.notifyDefault")}</option>
          {channels.filter((c) => c !== "default").map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
          <option value="off">{t("orders.notifyOff")}</option>
        </select>
      </label>
      {err && <p className="orders-err">{err}</p>}
      <TeamSection onSaved={onSaved} />
    </div>
  );
}

type MemberChange = { role: string; title?: string; i18n?: Member["i18n"]; agent?: string; summary?: string; model?: string | null; permission?: Permission; enabled?: boolean };

/**
 * The team (docs/orders.md#team): every member with its title, what it is given, its model and
 * permission and whether the Director may use it; a member added from this Space's agents; one
 * the person added removed. Every change is one `PUT /api/team`; a refusal is shown as it came.
 */
function TeamSection({ onSaved }: { onSaved: () => void }) {
  const { t } = useLang();
  const [team, setTeam] = useState<TeamView | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    getJson<TeamView>("/api/team").then(setTeam).catch((e) => setErr(String((e as Error).message || e)));
  }, []);
  const put = (body: { members?: MemberChange[]; remove?: string[] }) =>
    sendJson<TeamView>("PUT", "/api/team", body)
      .then((d) => { setTeam(d); setErr(""); onSaved(); return true; })
      .catch((e) => { setErr(String((e as Error).message || e)); return false; });
  return (
    <section className="orders-team" aria-label={t("orders.team")}>
      <p className="orders-head">{t("orders.team")}</p>
      <p className="task-desc">{t("orders.team.blurb")}</p>
      {team === null && !err && <p className="task-desc">{t("common.loading")}</p>}
      {team?.members.map((m) => <MemberRow key={`${m.role}:${m.updatedAt}`} member={m} team={team} put={put} />)}
      {team && <AddMember team={team} put={put} />}
      <p className="task-desc">{t("orders.team.rulesNote")}</p>
      <p className="task-desc">{t("orders.modelNote")}</p>
      {err && <p className="orders-err" role="alert">{err}</p>}
    </section>
  );
}

function MemberRow({ member: m, team, put }: { member: Member; team: TeamView; put: (body: { members?: MemberChange[]; remove?: string[] }) => Promise<boolean> }) {
  const { lang, t } = useLang();
  const director = m.role === "director";
  // The title is edited in the panel's language: Chinese goes to `i18n.zh`, else the plain title.
  const shownTitle = (lang === "zh" && m.i18n?.zh?.title) || m.title;
  const [title, setTitle] = useState(shownTitle);
  const [summary, setSummary] = useState(m.summary);
  const change = (patch: Omit<MemberChange, "role">) => put({ members: [{ role: m.role, ...patch }] });
  const saveTitle = () => {
    const v = title.trim();
    if (!v || v === shownTitle) return setTitle(shownTitle);
    void change(lang === "zh" ? { i18n: { ...m.i18n, zh: { ...m.i18n?.zh, title: v } } } : { title: v });
  };
  const saveSummary = () => {
    if (summary.trim() !== m.summary.trim()) void change({ summary });
  };
  const info = team.agents.find((a) => a.id === m.agent);
  const agentTitle = info?.title;
  // A member on another machine takes that machine's models; its permission applies there.
  const machine = m.agent.split("/").length === 3 ? m.agent.split("/")[0]! : "";
  const options = machine ? (info?.models ?? []) : team.options;
  return (
    <div className={`orders-member${m.enabled ? "" : " off"}${m.permission === "full" ? " full" : ""}`}>
      <div className="orders-member-head">
        <input className="setselect orders-member-title" value={title} aria-label={t("orders.team.title")} onChange={(e) => setTitle(e.target.value)} onBlur={saveTitle} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
        <span className="task-badge" title={m.agent}>{m.role}</span>
        {m.builtin && <span className="task-badge">{t("orders.team.builtin")}</span>}
        {m.permission === "full" && <FullMark />}
        {!m.builtin && (
          <button className="inbox-pill orders-member-remove" onClick={() => confirm(t("orders.team.removeConfirm", { name: shownTitle })) && void put({ remove: [m.role] })}>
            {t("orders.team.remove")}
          </button>
        )}
      </div>
      <small className="orders-member-agent">
        {agentTitle ? `${agentTitle} · ${m.agent}` : m.agent}
        {machine && ` · ${t("orders.team.onMachine", { machine })}`}
        {machine && info?.offline && ` · ${t("orders.team.offline")}`}
        {machine && !info && ` · ${t("orders.team.gone", { machine })}`}
      </small>
      {machine && info?.unavailable && <p className="orders-warn">{info.unavailable}</p>}
      <textarea className="orders-member-summary" rows={2} value={summary} placeholder={t("orders.team.summaryHint")} aria-label={t("orders.team.summary")} onChange={(e) => setSummary(e.target.value)} onBlur={saveSummary} />
      <div className="orders-member-opts">
        <label>
          <span>{t("orders.team.model")}</span>
          <select className="setselect" value={m.model ?? ""} onChange={(e) => void change({ model: e.target.value || null })}>
            <option value="">{t("orders.modelDefault")}</option>
            {m.model && !options.some((o) => o.value === m.model) && <option value={m.model}>{m.model}</option>}
            {options.map((o) => (
              <option key={o.value} value={o.value} disabled={!!o.unavailable && o.value !== m.model}>
                {o.value} · {o.model}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{t("orders.team.permission")}</span>
          <select className="setselect" value={m.permission} onChange={(e) => void change({ permission: e.target.value as Permission })}>
            {(team.permissions?.length ? team.permissions : (["ask", "edit", "full"] as Permission[])).map((p) => (
              <option key={p} value={p}>
                {t(PERM_KEY[p])}
              </option>
            ))}
          </select>
        </label>
        {director ? (
          <span className="task-desc orders-member-always">{t("orders.team.directorAlways")}</span>
        ) : (
          <label className="orders-member-enabled">
            <input type="checkbox" checked={m.enabled} onChange={(e) => void change({ enabled: e.target.checked })} />
            <span>{t("orders.team.enabled")}</span>
          </label>
        )}
      </div>
      {m.permission === "full" && <p className="orders-warn">{t("orders.team.fullWarning", { name: shownTitle })}</p>}
      {machine && m.permission !== "ask" && <p className="orders-warn">{t("orders.team.peerTrust", { name: shownTitle, machine })}</p>}
    </div>
  );
}

/** A short lowercase role from an agent's name: `ai-design/designer` → `designer`. */
const roleOf = (agent: string) => (agent.split("/").pop() ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);

function AddMember({ team, put }: { team: TeamView; put: (body: { members?: MemberChange[] }) => Promise<boolean> }) {
  const { t } = useLang();
  const [agent, setAgent] = useState("");
  const [role, setRole] = useState("");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const choices = team.agents.filter((a) => a.id !== DIRECTOR);
  const pick = (id: string) => {
    const a = choices.find((x) => x.id === id);
    setAgent(id);
    setRole(id ? roleOf(id) : "");
    setTitle(a?.title ?? "");
    setSummary(a?.description ?? "");
  };
  const add = async () => {
    if (!agent || !role.trim() || !title.trim() || busy) return;
    setBusy(true);
    const ok = await put({ members: [{ role: role.trim(), agent, title: title.trim(), summary }] });
    setBusy(false);
    if (ok) pick("");
  };
  return (
    <div className="orders-member orders-add">
      <label>
        <span>{t("orders.team.add")}</span>
        <select className="setselect" value={agent} onChange={(e) => pick(e.target.value)}>
          <option value="">{t("orders.team.pickAgent")}</option>
          {choices.filter((a) => !a.peer).map((a) => (
            <option key={a.id} value={a.id}>
              {a.title} · {a.id}
            </option>
          ))}
          {[...new Set(choices.filter((a) => a.peer).map((a) => a.peer!))].map((peer) => (
            <optgroup key={peer} label={t("orders.team.machineGroup", { machine: peer })}>
              {choices.filter((a) => a.peer === peer).map((a) => (
                <option key={a.id} value={a.id} disabled={!!a.offline || !!a.unavailable} title={a.unavailable}>
                  {a.title} · {a.id}{a.offline ? ` (${t("orders.team.offline")})` : a.unavailable ? ` (${t("orders.team.unavailable")})` : ""}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      {agent && (
        <>
          <div className="orders-member-opts">
            <label>
              <span>{t("orders.team.role")}</span>
              <input className="setselect orders-add-role" value={role} placeholder="designer" aria-describedby="orders-role-hint" onChange={(e) => setRole(e.target.value.toLowerCase())} />
            </label>
            <label>
              <span>{t("orders.team.title")}</span>
              <input className="setselect" value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
          </div>
          <small id="orders-role-hint" className="orders-member-agent">{t("orders.team.roleHint")}</small>
          <textarea className="orders-member-summary" rows={2} value={summary} placeholder={t("orders.team.summaryHint")} aria-label={t("orders.team.summary")} onChange={(e) => setSummary(e.target.value)} />
          <div className="orders-order-actions">
            <button className="inbox-pill on" disabled={busy || !role.trim() || !title.trim()} onClick={() => void add()}>
              {t("orders.team.addButton")}
            </button>
            <button className="inbox-pill" onClick={() => pick("")}>
              {t("common.cancel")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
