import { useEffect, useState } from "react";
import { Glyph } from "../Glyph.tsx";
import { type ModelChoice, getJson, sendJson } from "../api.ts";
import { browserZone, dateTime, relTime, untilTime } from "../format.ts";
import { type Key, useLang } from "../i18n.ts";
import { Avatar } from "../OrdersBits.tsx";
import { ConfirmButton } from "../Controls.tsx";
import { EmptyState, Loading } from "../States.tsx";
import { imeKey } from "../ime-keys.ts";
import { type HeadActions, OrdersHead } from "./OrdersConversation.tsx";
import { type Member, machineOf, nameIn } from "../orders-rules.ts";
import { DEFAULT_PRESET, type Draft, PRESET_KINDS, type Preset, type Schedule, dayName, draftBody, draftOf, draftSchedule, chooseTellDone, scheduleWords, tellsDone, tomorrowAtNine, zonedDateTime } from "./orders-schedule.ts";

/**
 * Scheduled orders (定时, docs/orders.md#scheduled-orders), in place of the centre and the rail. On
 * top one line in the person's words ("every weekday at 9, sum up yesterday's to-dos"), read by the
 * Space's model into a proposal (`POST /api/orders/schedules/propose` with the browser's zone) and
 * shown as a card to create, edit or drop; words with no time open the form instead. The form
 * (also Edit) has the title, the instruction, To, the model, a cadence preset, where each run
 * goes and whether the person is told when it is done. Below, every schedule: its switch, title, cadence in words, next and last run, why its last
 * order was not given or failed (a one-time one is given with Run now or its switch), Run now,
 * Edit and Delete (on a second click).
 */

export type ScheduleView = { id: number; title: string; text: string; to: string | null; model: string | null; schedule: Schedule; into: "new" | "same"; topicId: number | null; enabled: boolean; createdAt: string; lastAt: string | null; nextAt: string | null; lastOrderId: number | null; /** Why its last due order was not given, or its turn failed, and when; absent from an older Space. */ lastError?: string | null; errorAt?: string | null; /** Tell the person when an order of it is done; null: of a one-time one. */ tellDone?: boolean | null };
type Proposal = { title: string; text: string; schedule: Schedule; nextAt: string };

const KIND_KEY: Record<Preset["kind"], Key> = { daily: "orders.sched.kind.daily", weekdays: "orders.sched.kind.weekdays", weekly: "orders.sched.kind.weekly", hours: "orders.sched.kind.hours", once: "orders.sched.kind.once" };

export type SchedulesProps = {
  members: Member[];
  options: ModelChoice[];
  head: HeadActions;
  /** Open the topic a run's order went to. */
  onOpenOrder: (order: number) => void;
  /** Words to start from (`/schedule …`, the hero's example), once per `at`. */
  prefill?: { text: string; at: number } | null;
  /** Static renders (tests, screenshots): the list and an open form. */
  initial?: { schedules?: ScheduleView[]; draft?: Draft | null; proposal?: Proposal | null };
  zone?: string;
};

const blankDraft = (text = ""): Draft => ({ id: null, title: "", text, to: "director", model: "", preset: DEFAULT_PRESET, into: "new" });

export default function OrdersSchedules({ members, options, head, onOpenOrder, prefill, initial, zone = browserZone() }: SchedulesProps) {
  const { lang, t } = useLang();
  const [list, setList] = useState<ScheduleView[] | null>(initial?.schedules ?? null);
  const [err, setErr] = useState("");
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const [proposal, setProposal] = useState<Proposal | null>(initial?.proposal ?? null);
  const [proposalTo, setProposalTo] = useState("director");
  const [proposalInto, setProposalInto] = useState<"new" | "same">("new");
  const [note, setNote] = useState("");
  const [draft, setDraft] = useState<Draft | null>(initial?.draft ?? null);
  const load = () => getJson<{ schedules: ScheduleView[] }>("/api/orders/schedules").then((d) => { setList(d.schedules); setErr(""); }).catch((e) => setErr(String((e as Error).message || e)));
  useEffect(() => {
    if (!initial?.schedules) void load();
  }, []);
  useEffect(() => {
    if (!prefill) return;
    setWords(prefill.text);
    setProposal(null);
    setNote("");
  }, [prefill?.at]);

  const local = members.filter((m) => m.enabled && !machineOf(m.agent));
  const nameOf = (role: string | null) => {
    const m = members.find((x) => x.role === (role ?? "director"));
    return m ? nameIn(lang, m) : role ?? t("orders.director");
  };

  const propose = async () => {
    const text = words.trim();
    if (!text || busy) return;
    setBusy(true);
    setNote("");
    try {
      const r = await fetch("/api/orders/schedules/propose", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, timezone: zone }) });
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; proposal?: Proposal; error?: string };
      if (r.status === 422) {
        setNote(t("orders.sched.noTime", { reason: j.error ?? "" }));
        setDraft(blankDraft(text));
      } else if (!j.ok || !j.proposal) setNote(j.error || `HTTP ${r.status}`);
      else {
        setProposal(j.proposal);
        setProposalTo("director");
        setProposalInto("new");
      }
    } catch (e) {
      setNote(String((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  };

  const save = async (body: Record<string, unknown>, id: number | null) => {
    try {
      await sendJson(id ? "PATCH" : "POST", id ? `/api/orders/schedules/${id}` : "/api/orders/schedules", body);
      setErr("");
      setDraft(null);
      setProposal(null);
      setWords("");
      setNote("");
      await load();
      return true;
    } catch (e) {
      setErr(String((e as Error).message || e));
      return false;
    }
  };
  const act = (p: Promise<unknown>) => p.then(() => { setErr(""); return load(); }).catch((e) => setErr(String((e as Error).message || e)));
  const edit = (s: ScheduleView) => {
    setDraft(draftOf(s, zone));
    setProposal(null);
  };

  return (
    <>
      <OrdersHead {...head}>
        <span className="orders-title">{t("orders.view.scheduled")}</span>
      </OrdersHead>
      <div className="orders-scroll">
        <div className="orders-col orders-sched">
          <div className="orders-sched-say">
            <div className="composer orders-composer orders-composer-line">
              <Glyph name="calendar" size={15} />
              <input value={words} placeholder={t("orders.sched.say")} aria-label={t("orders.sched.sayLabel")} onChange={(e) => setWords(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !imeKey(e)) { e.preventDefault(); void propose(); } }} />
              <button type="button" className="chat-send" title={t("orders.sched.read")} aria-label={t("orders.sched.read")} disabled={!words.trim() || busy} onClick={() => void propose()}>
                <Glyph name="send" size={16} weight={1.6} />
              </button>
            </div>
            <div className="orders-sched-say-foot">
              <span className="orders-quiet">{busy ? t("orders.sched.reading") : t("orders.sched.sayHint", { zone })}</span>
              <button type="button" className="linkbtn" onClick={() => { setDraft(blankDraft(words)); setProposal(null); }}>
                {t("orders.sched.manual")}
              </button>
            </div>
            {note && <p className="orders-warn-line" role="status">{note}</p>}
          </div>

          {proposal && !draft && (
            <section className="orders-sched-card proposal" aria-label={t("orders.sched.proposal")}>
              <p className="orders-sched-kicker">{t("orders.sched.proposal")}</p>
              <h3>{proposal.title}</h3>
              <p className="orders-sched-text">{proposal.text}</p>
              <dl className="orders-facts">
                <dt>{t("orders.sched.when")}</dt>
                <dd>{scheduleWords(proposal.schedule, lang, zone)}</dd>
                <dt>{t("orders.sched.next")}</dt>
                <dd>{zonedDateTime(proposal.nextAt, lang, zone)} <small>· {untilTime(proposal.nextAt, lang)}</small></dd>
                <dt>{t("orders.to")}</dt>
                <dd>
                  <select className="setselect" value={proposalTo} aria-label={t("orders.to")} onChange={(e) => setProposalTo(e.target.value)}>
                    {local.map((m) => <option key={m.role} value={m.role}>{nameIn(lang, m)}</option>)}
                  </select>
                </dd>
                <dt>{t("orders.sched.into")}</dt>
                <dd>
                  <select className="setselect" value={proposalInto} aria-label={t("orders.sched.into")} onChange={(e) => setProposalInto(e.target.value as "new" | "same")}>
                    <option value="new">{t("orders.sched.intoNew")}</option>
                    <option value="same">{t("orders.sched.intoSame")}</option>
                  </select>
                </dd>
              </dl>
              <div className="orders-sched-actions">
                <button type="button" className="btn2 sm" onClick={() => setProposal(null)}>
                  {t("common.cancel")}
                </button>
                <button type="button" className="btn2 sm" onClick={() => {
                  setDraft(draftOf({ id: null, title: proposal.title, text: proposal.text, to: proposalTo, model: null, schedule: proposal.schedule, into: proposalInto }, zone));
                }}>
                  {t("orders.sched.edit")}
                </button>
                <button type="button" className="btn2 sm primary" onClick={() => void save({ title: proposal.title, text: proposal.text, schedule: proposal.schedule, into: proposalInto, ...(proposalTo !== "director" ? { to: proposalTo } : {}) }, null)}>
                  {t("orders.sched.create")}
                </button>
              </div>
            </section>
          )}

          {draft && <ScheduleForm draft={draft} members={local} options={options} zone={zone} onCancel={() => setDraft(null)} onSave={(body) => save(body, draft.id)} />}

          {err && <p className="orders-err" role="alert">{err}</p>}

          <section className="orders-sched-list" aria-label={t("orders.sched.list")}>
            <p className="orders-head">{t("orders.sched.list")}</p>
            {list === null && !err && <Loading small />}
            {list?.length === 0 && (
              <EmptyState className="orders-board-empty" icon={<Glyph name="calendar" size={28} weight={1} />} title={t("orders.sched.none")} />
            )}
            {list?.map((s) => (
              <article key={s.id} className={`orders-sched-row${s.enabled ? "" : " off"}`}>
                <input type="checkbox" role="switch" className="switch orders-sched-switch" title={t(s.enabled ? "orders.sched.on" : "orders.sched.off")} checked={s.enabled} aria-label={t("orders.sched.enabled", { title: s.title })} onChange={(e) => act(sendJson("PATCH", `/api/orders/schedules/${s.id}`, { enabled: e.target.checked }))} />
                <div className="orders-sched-main">
                  <div className="orders-sched-title">
                    <b>{s.title}</b>
                    <span className="orders-sched-to"><Avatar name={nameOf(s.to)} size="sm" />{nameOf(s.to)}</span>
                  </div>
                  <p className="orders-sched-cadence">{scheduleWords(s.schedule, lang, zone)}{s.into === "same" ? ` · ${t("orders.sched.intoSameShort")}` : ""}</p>
                  <p className="orders-sched-times">
                    {s.nextAt ? <span title={zonedDateTime(s.nextAt, lang, zone)}>{t("orders.sched.nextIn", { when: untilTime(s.nextAt, lang) })}</span> : <span>{t(s.enabled ? "orders.sched.noNext" : "orders.sched.off")}</span>}
                    {s.lastAt && (
                      <span title={dateTime(s.lastAt, lang)}>
                        {t("orders.sched.lastRun", { when: relTime(s.lastAt, lang) })}
                        {s.lastOrderId && (
                          <button type="button" className="linkbtn" onClick={() => onOpenOrder(s.lastOrderId!)}>
                            {t("orders.sched.openRun")}
                          </button>
                        )}
                      </span>
                    )}
                  </p>
                  {s.lastError && (
                    <p className="orders-warn-line" title={s.errorAt ? dateTime(s.errorAt, lang) : undefined}>
                      {t(s.schedule.kind === "at" ? "orders.sched.failedOnce" : "orders.sched.failed", { when: s.errorAt ? relTime(s.errorAt, lang) : "", reason: s.lastError })}
                    </p>
                  )}
                </div>
                <div className="orders-sched-actions">
                  <button type="button" className="btn2 sm" onClick={() => act(sendJson("POST", `/api/orders/schedules/${s.id}/run`))}>
                    {t("orders.sched.runNow")}
                  </button>
                  <button type="button" className="btn2 sm" onClick={() => edit(s)}>
                    {t("orders.sched.edit")}
                  </button>
                  <ConfirmButton label={t("orders.delete")} ask={t("orders.sched.deleteAsk")} onConfirm={() => act(sendJson("DELETE", `/api/orders/schedules/${s.id}`))} />
                </div>
              </article>
            ))}
            <p className="orders-quiet">{t("orders.sched.machineOn")}</p>
          </section>
        </div>
      </div>
    </>
  );
}

/** The schedule form (new, or Edit): title, instruction, To, model, a cadence preset, where each run goes, whether to tell when it is done. */
function ScheduleForm({ draft, members, options, zone, onCancel, onSave }: { draft: Draft; members: Member[]; options: ModelChoice[]; zone: string; onCancel: () => void; onSave: (body: Record<string, unknown>) => Promise<boolean> }) {
  const { lang, t } = useLang();
  const [d, setD] = useState(draft);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setD(draft), [draft]);
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }));
  const setKind = (kind: Preset["kind"]) => {
    const time = "time" in d.preset ? d.preset.time : "09:00";
    set({ custom: undefined, preset: kind === "hours" ? { kind, n: 2 } : kind === "once" ? { kind, local: tomorrowAtNine(zone) } : kind === "weekly" ? { kind, day: 1, time } : { kind, time } });
  };
  let schedule: Schedule | null = null;
  let bad = "";
  try {
    schedule = draftSchedule(d, zone);
  } catch (e) {
    bad = (e as Error).message;
  }
  const submit = async () => {
    if (!d.title.trim() || !d.text.trim() || !schedule || busy) return setErr(!schedule ? bad : t("orders.sched.needWords"));
    const body = draftBody(d, zone, draft);
    // Nothing changed: nothing to save.
    if (!Object.keys(body).length) return onCancel();
    setBusy(true);
    const ok = await onSave(body);
    setBusy(false);
    if (ok) setErr("");
  };
  const p = d.preset;
  return (
    <section className="orders-sched-card form" aria-label={t(d.id ? "orders.sched.editTitle" : "orders.sched.newTitle")}>
      <p className="orders-sched-kicker">{t(d.id ? "orders.sched.editTitle" : "orders.sched.newTitle")}</p>
      <div className="orders-form">
        <label>
          <span>{t("orders.sched.title")}</span>
          <input className="field sm" value={d.title} placeholder={t("orders.sched.titleHint")} onChange={(e) => set({ title: e.target.value })} />
        </label>
        <label>
          <span>{t("orders.sched.text")}</span>
          <textarea className="field sm orders-form-text" rows={3} value={d.text} placeholder={t("orders.sched.textHint")} onChange={(e) => set({ text: e.target.value })} />
        </label>
        <div className="orders-form-row">
          <label>
            <span>{t("orders.to")}</span>
            <select className="field sm" value={d.to} onChange={(e) => set({ to: e.target.value })}>
              {members.map((m) => <option key={m.role} value={m.role}>{nameIn(lang, m)}</option>)}
            </select>
          </label>
          <label>
            <span>{t("orders.team.model")}</span>
            <select className="field sm" value={d.model} onChange={(e) => set({ model: e.target.value })}>
              <option value="">{t("orders.model.default")}</option>
              {options.map((o) => <option key={o.value} value={o.value} disabled={!!o.unavailable && o.value !== d.model}>{o.runtime} · {o.model}</option>)}
            </select>
          </label>
        </div>
        <div className="orders-form-row">
          <label>
            <span>{t("orders.sched.cadence")}</span>
            <select className="field sm" value={d.custom ? "custom" : p.kind} onChange={(e) => setKind(e.target.value as Preset["kind"])}>
              {d.custom && <option value="custom">{scheduleWords(d.custom, lang, zone)}</option>}
              {PRESET_KINDS.map((k) => <option key={k} value={k}>{t(KIND_KEY[k])}</option>)}
            </select>
          </label>
          {!d.custom && p.kind === "weekly" && (
            <label>
              <span>{t("orders.sched.day")}</span>
              <select className="field sm" value={p.day} onChange={(e) => set({ preset: { ...p, day: Number(e.target.value) } })}>
                {[1, 2, 3, 4, 5, 6, 0].map((n) => <option key={n} value={n}>{dayName(n, lang)}</option>)}
              </select>
            </label>
          )}
          {!d.custom && (p.kind === "daily" || p.kind === "weekdays" || p.kind === "weekly") && (
            <label>
              <span>{t("orders.sched.at")}</span>
              <input className="field sm" type="time" value={p.time} onChange={(e) => set({ preset: { ...p, time: e.target.value } })} />
            </label>
          )}
          {!d.custom && p.kind === "hours" && (
            <label>
              <span>{t("orders.sched.hours")}</span>
              <input className="field sm" type="number" min={1} max={168} value={p.n} onChange={(e) => set({ preset: { kind: "hours", n: Number(e.target.value) } })} />
            </label>
          )}
          {!d.custom && p.kind === "once" && (
            <label>
              <span>{t("orders.sched.at")}</span>
              <input className="field sm" type="datetime-local" value={p.local} onChange={(e) => set({ preset: { kind: "once", local: e.target.value } })} />
            </label>
          )}
        </div>
        <p className="orders-quiet">{schedule ? scheduleWords(schedule, lang, zone) : bad}</p>
        <label>
          <span>{t("orders.sched.into")}</span>
          <select className="field sm" value={d.into} onChange={(e) => set({ into: e.target.value as "new" | "same" })}>
            <option value="new">{t("orders.sched.intoNew")}</option>
            <option value="same">{t("orders.sched.intoSame")}</option>
          </select>
        </label>
        <label className="orders-form-check">
          <input type="checkbox" checked={tellsDone(d)} onChange={(e) => set({ tellDone: chooseTellDone(d, e.target.checked) })} />
          <span>{t("orders.sched.tellDone")}</span>
        </label>
      </div>
      {err && <p className="orders-err" role="alert">{err}</p>}
      <div className="orders-sched-actions">
        <button type="button" className="btn2 sm" onClick={onCancel}>
          {t("common.cancel")}
        </button>
        <button type="button" className="btn2 sm primary" disabled={busy || !d.title.trim() || !d.text.trim() || !schedule} onClick={() => void submit()}>
          {t(d.id ? "orders.sched.save" : "orders.sched.create")}
        </button>
      </div>
    </section>
  );
}
