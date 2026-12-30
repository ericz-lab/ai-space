import { useEffect, useState } from "react";
import { type AppInfo, getJson } from "./api.ts";
import { type CallTrace, fallbackNote, traceLines } from "./call-trace.ts";
import { type Key, type Lang, LOCALE, localized, useLang } from "./i18n.ts";
import { Segmented } from "./Controls.tsx";
import { fmtCost } from "./usage-format.ts";
import { dateTime, fmtDuration, fmtTokens, relTime } from "./format.ts";
import { Budgets, RuntimeLimits } from "./UsageBudgets.tsx";
import { EmptyState, Loading, Notice } from "./States.tsx";
import { pollWhileVisible } from "./poll.ts";

// Model usage page under Settings: what the model service recorded, read-only.
// - The ledger is the open Space's own: its apps' calls, including those it sent to another machine.
//   The header names the Space.
// - Reads `GET /api/model/usage?window=…` when shown and every 30 s while the tab is visible.
// - One window at a time (5h matches a subscription's rolling quota; 24h, 7d, 30d for trends).
// - Rows are app → tag → model, largest first; a model table and the last calls follow.
// - On a hub the peers' calls are in too: the app as `<peer>/<app>` (who started it), the model as
//   `<machine>:<model>` when another machine ran it (docs/model-machines.md#ledger).
// - A call that fell back says from which model; one with a trace opens to how it was placed (docs/model.md#trace).
// - Above the window: the daily budgets and each runtime's limits (UsageBudgets.tsx).
// Token figures are what the runtime reported; a call with none shows a dash, nothing is estimated.

type Totals = { calls: number; errors: number; inputTokens: number; cacheWriteTokens: number; cacheReadTokens: number; outputTokens: number; tokens: number; costUsd: number; unpriced?: number; durationMs: number };
type UsageInfo = {
  window: string;
  since: string;
  space?: string;
  backend: string;
  totals: Totals;
  byApp: (Totals & { app: string })[];
  byTag: (Totals & { app: string; tag: string; model: string; machine?: string })[];
  byModel: (Totals & { model: string; machine?: string })[];
  byBackend: (Totals & { backend: string; origin: string })[];
  history: { firstAt?: string; totals: Totals; days: (Totals & { day: string })[] };
  /** On a hub: each peer, whether its rows are in, and from when. */
  peers?: { name: string; ok: boolean; asOf?: string; error?: string }[];
};
type Metric = "tokens" | "costUsd" | "calls";
const METRICS: Metric[] = ["tokens", "costUsd", "calls"];
type CallInfo = {
  id: number;
  app: string;
  tag: string;
  model: string;
  machine?: string;
  /** The peer this call comes from, on a hub. */
  peer?: string;
  modelSource?: string;
  backend: string;
  origin: string;
  status: "ok" | "error";
  error?: string;
  startedAt: string;
  durationMs: number;
  usage?: { inputTokens: number; cacheWriteTokens: number; cacheReadTokens: number; outputTokens: number };
  costUsd?: number;
  /** The first choice when another candidate of its fallback list answered. */
  fallbackFrom?: string;
  tries?: number;
  trace?: CallTrace;
};

const WINDOWS = ["5h", "24h", "7d", "30d"] as const;

/** The model with the machine that ran it, when that is not this one: `david:gpt-6-luna`. */
export const modelOn = (r: { model: string; machine?: string }): string => (r.machine ? `${r.machine}:${r.model}` : r.model);

/**
 * A sum of costs that may leave calls out: the built-in gateway's calls with no price are not free,
 * so a sum of only those reads "unpriced", and a sum with some says how many it left out.
 */
export const fmtCostOf = (x: { costUsd: number; unpriced?: number }, t: (k: "usage.unpriced" | "usage.plusUnpriced", v?: Record<string, string | number>) => string): string => {
  if (!x.unpriced) return fmtCost(x.costUsd);
  return x.costUsd ? `${fmtCost(x.costUsd)} ${t("usage.plusUnpriced", { n: x.unpriced })}` : t("usage.unpriced");
};

const DAY = 86400_000;
const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** Monday of the UTC week a day belongs to. */
const weekStart = (ms: number) => ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY;
const fmtMetric = (m: Metric, v: number) => (m === "costUsd" ? fmtCost(v) : m === "tokens" ? fmtTokens(v) : v.toLocaleString());

/**
 * The history: lifetime cards, a day grid over the last 52 weeks (one column per
 * week, Monday at the top, shade by quartile of the chosen metric among days with
 * calls) and weekly bars. Weeks are UTC, Monday-based, like the ledger's days.
 */
function History({ h, metric, setMetric }: { h: UsageInfo["history"]; metric: Metric; setMetric: (m: Metric) => void }) {
  const { lang, t } = useLang();
  const byDay = new Map(h.days.map((d) => [d.day, d]));
  const today = weekStart(Date.now());
  const firstWeek = today - 51 * 7 * DAY;
  const weeks: number[] = [];
  for (let w = firstWeek; w <= today; w += 7 * DAY) weeks.push(w);
  const values = h.days.map((d) => d[metric]).filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p: number) => values[Math.min(values.length - 1, Math.floor(values.length * p))] ?? 0;
  const cuts = [q(0.25), q(0.5), q(0.75)];
  const level = (v: number) => (v <= 0 ? 0 : v <= cuts[0]! ? 1 : v <= cuts[1]! ? 2 : v <= cuts[2]! ? 3 : 4);
  const daysRecorded = h.firstAt ? Math.max(1, Math.ceil((Date.now() - new Date(h.firstAt).getTime()) / DAY)) : 0;

  const weekly = new Map<number, number>();
  for (const d of h.days) {
    const w = weekStart(Date.parse(`${d.day}T00:00:00Z`));
    weekly.set(w, (weekly.get(w) ?? 0) + d[metric]);
  }
  const bars = [...weekly.entries()].sort(([a], [b]) => a - b).slice(-12);
  const max = Math.max(1, ...bars.map(([, v]) => v));
  const months: { col: number; label: string }[] = [];
  let lastMonth = -1;
  weeks.forEach((w, i) => {
    const m = new Date(w).getUTCMonth();
    if (m !== lastMonth) {
      months.push({ col: i, label: new Date(w).toLocaleDateString(LOCALE[lang], { month: "short", timeZone: "UTC" }) });
      lastMonth = m;
    }
  });

  return (
    <section className="task-group">
      <div className="task-app">
        <span className="svc-name">{t("usage.history")}</span>
        <Segmented className="usage-windows" label={t("usage.history")} value={metric} onChange={setMetric} items={METRICS.map((m) => ({ id: m, label: t(`usage.metric.${m}`) }))} />
      </div>
      <div className="usage-cards">
        <div className="usage-card">
          <b>{daysRecorded}</b>
          <span>{t("usage.daysRecorded")}</span>
        </div>
        <div className="usage-card">
          <b>{h.totals.calls.toLocaleString()}</b>
          <span>{t("usage.calls")}{h.totals.errors ? t("usage.errors", { n: h.totals.errors }) : ""}</span>
        </div>
        <div className="usage-card">
          <b>{fmtTokens(h.totals.tokens)}</b>
          <span>{t("usage.tokens")}</span>
        </div>
        <div className="usage-card">
          <b>{fmtCostOf(h.totals, t)}</b>
          <span>{t("usage.costPerDay", { cost: fmtCost(daysRecorded ? h.totals.costUsd / daysRecorded : 0) })}</span>
        </div>
      </div>
      <div className="usage-scroll">
        <div className="usage-grid" style={{ gridTemplateColumns: `repeat(${weeks.length}, 11px)` }}>
          {months.map((m) => (
            <span key={m.col} className="usage-month" style={{ gridColumn: m.col + 1 }}>
              {m.label}
            </span>
          ))}
          {weeks.map((w, col) =>
            [0, 1, 2, 3, 4, 5, 6].map((row) => {
              const ms = w + row * DAY;
              const d = byDay.get(dayKey(ms));
              const v = d ? d[metric] : 0;
              const future = ms > Date.now();
              return <i key={`${col}-${row}`} className={`usage-day l${future ? "x" : level(v)}`} style={{ gridColumn: col + 1, gridRow: row + 2 }} title={`${dayKey(ms)} · ${d ? fmtMetric(metric, v) : t("usage.noCalls")}`} />;
            }),
          )}
        </div>
      </div>
      {bars.length > 0 && (
        <div className="usage-bars">
          {bars.map(([w, v]) => (
            <div key={w} className={`usage-bar${w === today ? " partial" : ""}`} title={`${dayKey(w)} · ${fmtMetric(metric, v)}`}>
              <span className="usage-bar-val">{fmtMetric(metric, v)}</span>
              <i style={{ height: `${Math.max(2, Math.round((v / max) * 100))}%` }} />
              <span className="usage-bar-lbl">{dayKey(w).slice(5).replace("-", "/")}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function TokenCells({ t }: { t: { inputTokens?: number; cacheWriteTokens?: number; cacheReadTokens?: number; outputTokens?: number } | undefined }) {
  return (
    <>
      <td>{fmtTokens(t?.inputTokens)}</td>
      <td>{fmtTokens(t?.cacheWriteTokens)}</td>
      <td>{fmtTokens(t?.cacheReadTokens)}</td>
      <td>{fmtTokens(t?.outputTokens)}</td>
    </>
  );
}

/** Model usage, a page under Settings. */
export default function Usage() {
  const { lang, t } = useLang();
  const [window, setWindow] = useState<(typeof WINDOWS)[number]>("24h");
  const [metric, setMetric] = useState<Metric>("tokens");
  const [usage, setUsage] = useState<UsageInfo | null>(null);
  const [calls, setCalls] = useState<CallInfo[]>([]);
  const [apps, setApps] = useState<Record<string, { title: string; i18n?: AppInfo["i18n"] }> | null>(null);
  const [appsErr, setAppsErr] = useState("");
  const [err, setErr] = useState("");
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let live = true;
    const load = () =>
      Promise.all([getJson<UsageInfo>(`/api/model/usage?window=${window}`), getJson<{ calls: CallInfo[] }>("/api/model/calls?limit=30")])
        .then(([u, c]) => {
          if (!live) return;
          setUsage(u);
          setCalls(c.calls || []);
          setErr("");
        })
        .catch((e) => live && setErr(String((e as Error).message || e)));
    void load();
    getJson<{ apps: AppInfo[] }>("/api/apps?all=1")
      // Keyed by id: a peer's app is `<peer>/<app>`, as its calls are.
      .then((d) => {
        setApps(Object.fromEntries((d.apps || []).map((a) => [a.id || a.name, { title: a.title, ...(a.i18n ? { i18n: a.i18n } : {}) }])));
        setAppsErr("");
      })
      .catch((e) => live && setAppsErr(String((e as Error).message || e)));
    const stop = pollWhileVisible(load, 30_000);
    return () => {
      live = false;
      stop();
    };
  }, [window, tries]);

  const label = (app: string) => {
    const a = apps?.[app];
    return a ? localized(lang as Lang, a).title : app;
  };
  const tot = usage?.totals;

  return (
    <div className="settings-detail">
      <div className="tasks usage" role="region" aria-label={t("usage.title")}>
        <div className="task-head">
          <b>{t("usage.title")}</b>
          <span className="chat-sub" title={t("usage.spaceHint")}>
            {usage ? `${usage.space ? `${t("usage.space", { space: usage.space })} · ` : ""}${t("usage.backend", { backend: usage.backend })}` : ""}
          </span>
          <Segmented className="usage-windows" label={t("usage.window")} value={window} onChange={setWindow} items={WINDOWS.map((w) => ({ id: w, label: w }))} />
        </div>
        <div className="task-body">
          <p className="task-note">{t("usage.costNote")}</p>
          {(err || appsErr) && <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => setTries((n) => n + 1) }}>{t("common.loadFailed", { error: err || appsErr })}</Notice>}
          {usage?.peers
            ?.filter((p) => !p.ok)
            .map((p) => (
              <Notice key={p.name} tone="warning">
                {p.asOf ? t("usage.peerStale", { peer: p.name, error: p.error ?? "", time: dateTime(p.asOf, lang) }) : t("usage.peerMissing", { peer: p.name, error: p.error ?? "" })}
              </Notice>
            ))}
          {usage === null && !err && <Loading />}
          {/* A budget is this Space's own (docs/model.md#budgets): its apps, not a peer's `<peer>/<app>`. */}
          <Budgets apps={apps && Object.entries(apps).filter(([id]) => !id.includes("/")).map(([id]) => ({ id, title: label(id) })).sort((a, b) => a.title.localeCompare(b.title, lang))} />
          <RuntimeLimits />
          {tot && (
            <div className="usage-cards">
              <div className="usage-card">
                <b>{tot.calls.toLocaleString()}</b>
                <span>{t("usage.calls")}{tot.errors ? t("usage.errors", { n: tot.errors }) : ""}</span>
              </div>
              <div className="usage-card">
                <b>{fmtTokens(tot.tokens)}</b>
                <span>{t("usage.tokens")}</span>
              </div>
              <div className="usage-card">
                <b>{fmtCostOf(tot, t)}</b>
                <span>{t("usage.cost")}</span>
              </div>
              <div className="usage-card">
                <b>{fmtDuration(tot.durationMs, lang)}</b>
                <span>{t("usage.time")}</span>
              </div>
            </div>
          )}
          {usage && !usage.totals.calls && <EmptyState title={t("usage.empty")} />}
          {usage && usage.byTag.length > 0 && (
            <section className="task-group">
              <div className="task-app">
                <span className="svc-name">{t("usage.byTag")}</span>
              </div>
              <div className="usage-scroll">
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>{t("usage.app")}</th>
                      <th>{t("usage.tag")}</th>
                      <th>{t("usage.model")}</th>
                      <th>{t("usage.calls")}</th>
                      <th title={t("usage.inputHint")}>{t("usage.input")}</th>
                      <th title={t("usage.cacheWriteHint")}>{t("usage.cacheWrite")}</th>
                      <th title={t("usage.cacheReadHint")}>{t("usage.cacheRead")}</th>
                      <th>{t("usage.output")}</th>
                      <th>{t("usage.cost")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.byTag.map((r) => (
                      <tr key={`${r.app}/${r.tag}/${modelOn(r)}`} className={r.errors ? "has-errors" : ""}>
                        <td title={r.app}>{label(r.app)}</td>
                        <td>{r.tag}</td>
                        <td>{modelOn(r)}</td>
                        <td title={r.errors ? t("usage.errors", { n: r.errors }) : undefined}>
                          {r.calls}
                          {r.errors ? <i className="usage-err">{r.errors}</i> : null}
                        </td>
                        <TokenCells t={r} />
                        <td>{fmtCostOf(r, t)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
          {usage && usage.byModel.length > 0 && (
            <section className="task-group">
              <div className="task-app">
                <span className="svc-name">{t("usage.byModel")}</span>
              </div>
              <div className="usage-scroll">
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>{t("usage.model")}</th>
                      <th>{t("usage.calls")}</th>
                      <th>{t("usage.input")}</th>
                      <th>{t("usage.cacheWrite")}</th>
                      <th>{t("usage.cacheRead")}</th>
                      <th>{t("usage.output")}</th>
                      <th>{t("usage.cost")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.byModel.map((r) => (
                      <tr key={modelOn(r)}>
                        <td>{modelOn(r)}</td>
                        <td>{r.calls}</td>
                        <TokenCells t={r} />
                        <td>{fmtCostOf(r, t)}</td>
                      </tr>
                    ))}
                    {usage.byBackend.map((r) => (
                      <tr key={`${r.backend}/${r.origin}`} className="usage-dim">
                        <td>
                          {r.backend} · {r.origin === "task" ? t("usage.originTask") : r.origin === "import" ? t("usage.originImport") : r.origin === "peer" ? t("usage.originPeer") : t("usage.originRun")}
                        </td>
                        <td>{r.calls}</td>
                        <TokenCells t={r} />
                        <td>{fmtCostOf(r, t)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
          {usage && usage.history.totals.calls > 0 && <History h={usage.history} metric={metric} setMetric={setMetric} />}
          {calls.length > 0 && (
            <section className="task-group">
              <div className="task-app">
                <span className="svc-name">{t("usage.recent")}</span>
              </div>
              <div className="runs">
                {calls.map((c) => {
                  const note = fallbackNote(c, lang as Lang);
                  return (
                  <div key={c.id} className="runrow" title={c.error || `${c.app}/${c.tag} · ${c.backend}${c.modelSource ? ` · ${t(`appModels.source.${c.modelSource}` as Key)}` : ""}`}>
                    <div className="run-line">
                      <span className={`status ${c.status === "ok" ? "ok" : "down"} usage-model`} title={modelOn(c)}>
                        <i />
                        <span className="usage-model-name">{modelOn(c)}</span>
                      </span>
                      <span className="usage-call">
                        {label(c.app)} · {c.tag}
                        {note && <span className="usage-fallback"> · ↪ {note}</span>}
                      </span>
                      <span className="run-time" title={dateTime(c.startedAt, lang)}>
                        {relTime(c.startedAt, lang)}
                      </span>
                      <span className="run-dur">
                        {c.usage ? `${fmtTokens(c.usage.inputTokens + c.usage.cacheWriteTokens + c.usage.cacheReadTokens + c.usage.outputTokens)} · ` : ""}
                        {c.costUsd !== undefined ? `${fmtCost(c.costUsd)} · ` : c.backend === "gateway" && c.status !== "error" ? `${t("usage.unpriced")} · ` : ""}
                        {fmtDuration(c.durationMs, lang)}
                      </span>
                    </div>
                    {c.error && <div className="run-err">{c.error}</div>}
                    {c.trace && (
                      <details className="usage-trace">
                        <summary>{t("usage.trace")}</summary>
                        <ol>
                          {traceLines(c.trace, lang as Lang).map((line, i) => (
                            <li key={i}>{line}</li>
                          ))}
                        </ol>
                      </details>
                    )}
                  </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
