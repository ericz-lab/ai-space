import { useEffect, useState } from "react";
import { getJson, type MachineCell, sendJson } from "./api.ts";
import { failureText } from "./call-trace.ts";
import { type Lang, useLang } from "./i18n.ts";
import { Notice } from "./States.tsx";
import { pollWhileVisible } from "./poll.ts";
import { browserZone, dateTime, fmtTokens, relTime, untilTime } from "./format.ts";
import { fmtCost, parseTokens } from "./usage-format.ts";

// Two sections at the top of Model usage (docs/model.md#budgets, docs/model-machines.md#status):
// - Daily budgets: each budget with what its day has used, set, changed and removed here. The
//   writes go to the owner's routes; the day is a day in the zone the budget carries, which a new
//   budget takes from this browser and an edited one keeps.
// - Runtime limits: each runtime that met its account's credit, quota or rate limit, whether it
//   rests now and until when, from the status table the fallback keeps (no second source).

/** A budget as `GET /api/model/budgets` sends it (src/space/model/budgets-api.ts `budgetView`). */
type Budget = {
  app?: string;
  tokens?: number;
  costUsd?: number;
  timezone: string;
  day: string;
  resetsAt: string;
  used: { tokens: number; costUsd: number; calls: number };
  exceeded?: "tokens" | "cost";
};

type Draft = { app: string; tokens: string; cost: string; timezone: string; editing: boolean };

/** The share of a limit used, as the width of a bar: 0 to 100. */
const share = (used: number, limit: number) => Math.max(0, Math.min(100, Math.round((used / limit) * 100)));

function Meter({ used, limit, text, over }: { used: number; limit: number; text: string; over: boolean }) {
  const pct = share(used, limit);
  return (
    <div className="budget-meter">
      <span className="budget-meter-text">{text}</span>
      <span className={`budget-bar${over ? " over" : pct >= 80 ? " near" : ""}`} role="meter" aria-valuemin={0} aria-valuemax={limit} aria-valuenow={Math.min(used, limit)} aria-label={text}>
        <i style={{ width: `${pct}%` }} />
      </span>
    </div>
  );
}

type Named = { id: string; title: string };

/** What a new budget may be for: the whole Space (`""`) and the apps, without those that have one. Saving over one would replace it. */
export function freeScopes(budgets: { app?: string }[], apps: Named[]): string[] {
  return ["", ...apps.map((a) => a.id)].filter((id) => !budgets.some((b) => (b.app ?? "") === id));
}

/** Daily budgets: the rows, and the form that adds or changes one. `apps` are this Space's own apps with their titles; null until they are read. */
export function Budgets({ apps }: { apps: Named[] | null }) {
  const { lang, t } = useLang();
  const [budgets, setBudgets] = useState<Budget[] | null>(null);
  const [err, setErr] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [formErr, setFormErr] = useState("");
  const [busy, setBusy] = useState(false);

  const load = () =>
    getJson<{ budgets: Budget[] }>("/api/model/budgets")
      .then((d) => {
        setBudgets(d.budgets);
        setErr("");
      })
      .catch((e) => setErr(String((e as Error).message || e)));
  useEffect(() => {
    void load();
    return pollWhileVisible(load, 30_000);
  }, []);

  const nameOf = (b: { app?: string }) => (b.app ? (apps?.find((a) => a.id === b.app)?.title ?? b.app) : t("budgets.space"));
  const pathOf = (app: string) => (app ? `/api/model/budgets/apps/${encodeURIComponent(app)}` : "/api/model/budgets/space");

  // Null until both are read: before that nobody knows what has a budget already.
  const free = budgets && apps && freeScopes(budgets, apps);

  const open = (b?: Budget) => {
    setFormErr("");
    setDraft(
      b
        ? { app: b.app ?? "", tokens: b.tokens !== undefined ? String(b.tokens) : "", cost: b.costUsd !== undefined ? String(b.costUsd) : "", timezone: b.timezone, editing: true }
        : { app: free?.[0] ?? "", tokens: "", cost: "", timezone: browserZone(), editing: false },
    );
  };

  const save = async () => {
    if (!draft) return;
    // Set meanwhile, in another window or from a terminal.
    if (!draft.editing && !free?.includes(draft.app)) return setFormErr(t("budgets.taken"));
    const tokens = draft.tokens.trim() ? parseTokens(draft.tokens) : null;
    const cost = draft.cost.trim() ? Number(draft.cost.trim().replace(/^\$/, "")) : null;
    if (tokens === undefined) return setFormErr(t("budgets.badTokens"));
    if (cost !== null && !(Number.isFinite(cost) && cost > 0)) return setFormErr(t("budgets.badCost"));
    if (tokens === null && cost === null) return setFormErr(t("budgets.needLimit"));
    setBusy(true);
    try {
      await sendJson("PUT", pathOf(draft.app), { tokens, costUsd: cost, timezone: draft.timezone });
      setDraft(null);
      await load();
    } catch (e) {
      setFormErr(String((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (b: Budget) => {
    setBusy(true);
    try {
      await sendJson("DELETE", pathOf(b.app ?? ""));
      await load();
    } catch (e) {
      setErr(String((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="task-group budgets" aria-label={t("budgets.title")}>
      <div className="task-app">
        <span className="svc-name">{t("budgets.title")}</span>
        {!draft && (
          <button type="button" className="btn2 sm budgets-add" onClick={() => open()} disabled={busy || !free?.length} title={free && !free.length ? t("budgets.allSet") : undefined}>
            {t("budgets.add")}
          </button>
        )}
      </div>
      <p className="task-note">{t("budgets.hint")}</p>
      {err && <Notice tone="danger">{t("common.loadFailed", { error: err })}</Notice>}
      {budgets?.length === 0 && !draft && <p className="task-note">{t("budgets.empty")}</p>}
      {budgets?.map((b) => (
        <div key={b.app ?? ""} className={`budget-row${b.exceeded ? " exceeded" : ""}`}>
          <div className="budget-head">
            <b className="budget-name" title={b.app ?? ""}>{nameOf(b)}</b>
            <span className="budget-when" title={dateTime(b.resetsAt, lang)}>
              {t("budgets.day", { day: b.day, zone: b.timezone })} · {t("budgets.resets", { time: untilTime(b.resetsAt, lang) })}
            </span>
            <span className="budget-actions">
              <button type="button" className="linkbtn" aria-label={`${t("budgets.edit")}: ${nameOf(b)}`} onClick={() => open(b)} disabled={busy}>{t("budgets.edit")}</button>
              <button type="button" className="linkbtn" aria-label={`${t("budgets.remove")}: ${nameOf(b)}`} onClick={() => void remove(b)} disabled={busy}>{t("budgets.remove")}</button>
            </span>
          </div>
          {b.tokens !== undefined && <Meter used={b.used.tokens} limit={b.tokens} over={b.exceeded === "tokens"} text={t("budgets.usedTokens", { used: fmtTokens(b.used.tokens), limit: fmtTokens(b.tokens) })} />}
          {b.costUsd !== undefined && <Meter used={b.used.costUsd} limit={b.costUsd} over={b.exceeded === "cost"} text={t("budgets.usedCost", { used: fmtCost(b.used.costUsd), limit: fmtCost(b.costUsd) })} />}
          {b.exceeded && <p className="budget-state" role="status">{t("budgets.exceeded")}</p>}
        </div>
      ))}
      {draft && (
        <div className="budget-form" role="form" aria-label={t(draft.editing ? "budgets.editTitle" : "budgets.add")}>
          <label>
            <span>{t("budgets.scope")}</span>
            <select className="field sm" value={draft.app} disabled={draft.editing || busy} onChange={(e) => setDraft({ ...draft, app: e.target.value })}>
              {(!draft.editing && free?.includes(draft.app) ? free : [draft.app]).map((app) => (
                <option key={app} value={app}>{nameOf({ app })}</option>
              ))}
            </select>
          </label>
          <label>
            <span>{t("budgets.tokens")}</span>
            <input className="field sm" inputMode="decimal" placeholder="2M" value={draft.tokens} disabled={busy} onChange={(e) => setDraft({ ...draft, tokens: e.target.value })} />
          </label>
          <label>
            <span>{t("budgets.cost")}</span>
            <input className="field sm" inputMode="decimal" placeholder="5" value={draft.cost} disabled={busy} onChange={(e) => setDraft({ ...draft, cost: e.target.value })} />
          </label>
          <p className="task-note budget-zone">{t("budgets.zone", { zone: draft.timezone })}</p>
          {formErr && <p role="alert" className="run-err">{formErr}</p>}
          <div className="budget-form-btns">
            <button type="button" className="btn2 sm" onClick={() => setDraft(null)} disabled={busy}>{t("common.cancel")}</button>
            <button type="button" className="btn2 sm primary" onClick={() => void save()} disabled={busy}>{t("common.save")}</button>
          </div>
        </div>
      )}
    </section>
  );
}

/** A cell's state now and its last limit, as words (docs/model-machines.md#status). */
export function limitLines(c: Pick<MachineCell, "limitedUntil" | "restKind" | "restSaid" | "lastLimit">, lang: Lang, t: ReturnType<typeof useLang>["t"], now = Date.now()): { now: string; resting: boolean; last?: string } {
  const resting = Boolean(c.limitedUntil && Date.parse(c.limitedUntil) > now);
  const cause = (kind: string | undefined) => (kind ? failureText(kind, lang) : t("runtimes.limited"));
  return {
    resting,
    now: resting ? t("limits.resting", { time: dateTime(c.limitedUntil!, lang), cause: cause(c.restKind) }) + (c.restSaid ? ` (${t("runtimes.restSaid")})` : "") : t("limits.ready"),
    ...(c.lastLimit ? { last: t("limits.last", { cause: cause(c.lastLimit.kind), ago: relTime(c.lastLimit.at, lang), time: dateTime(c.lastLimit.until, lang) }) } : {}),
  };
}

/** Runtime limits: each runtime that met its account's limit, with its rest now and the last limit it met. */
export function RuntimeLimits() {
  const { lang, t } = useLang();
  const [cells, setCells] = useState<MachineCell[] | null>(null);
  useEffect(() => {
    const load = () =>
      getJson<{ machines: MachineCell[] }>("/api/model/status")
        .then((d) => setCells(d.machines ?? []))
        .catch(() => setCells((c) => c ?? []));
    void load();
    return pollWhileVisible(load, 30_000);
  }, []);
  if (cells === null) return null;
  const now = Date.now();
  const shown = cells.filter((c) => c.lastLimit || (c.limitedUntil && Date.parse(c.limitedUntil) > now));
  return (
    <section className="task-group" aria-label={t("limits.title")}>
      <div className="task-app">
        <span className="svc-name">{t("limits.title")}</span>
      </div>
      <p className="task-note">{t("limits.hint")}</p>
      {shown.length === 0 && <p className="task-note">{t("limits.empty")}</p>}
      <div className="runs">
        {shown.map((c) => {
          const l = limitLines(c, lang, t, now);
          const name = c.machine ? `${c.machine}:${c.runtime}` : c.runtime;
          return (
            <div key={`${c.machine}|${c.runtime}`} className="runrow">
              <div className="run-line">
                <span className={`status ${l.resting ? "paused" : "ok"} usage-model`} title={name}>
                  <i />
                  <span className="usage-model-name">{name}</span>
                </span>
                <span className="usage-call">{l.now}</span>
              </div>
              {l.last && <div className="limit-last">{l.last}</div>}
            </div>
          );
        })}
      </div>
    </section>
  );
}
