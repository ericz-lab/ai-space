import { useEffect, useState } from "react";
import { type CapabilityApp, type DeliveryInfo, type EventInfo, getJson } from "./api.ts";
import { dateTime, relTime } from "./format.ts";
import { type Key, useLang } from "./i18n.ts";
import { EmptyState, Loading, Notice } from "./States.tsx";
import { pollWhileVisible } from "./poll.ts";

// Events page under Settings: a read-only view of the bus (docs/events.md).
// - The catalogue first: which apps provide capabilities and publish events, with call counts.
// - Then the recent events (`GET /api/events`, refreshed every 30 s while shown and the tab is visible); a row opens to its deliveries
//   (`GET /api/events/:id`): who got it by which method, and where each delivery stands.
// Nothing here mutates: retrying a dead delivery needs the operator token, which the browser never holds.

const STATUS: Record<DeliveryInfo["status"], { cls: string; key: Key }> = {
  pending: { cls: "paused", key: "events.pending" },
  sent: { cls: "running", key: "events.sent" },
  ok: { cls: "ok", key: "status.ok" },
  dead: { cls: "down", key: "events.dead" },
  skipped: { cls: "off", key: "events.skipped" },
};

function Deliveries({ id }: { id: number }) {
  const { lang, t } = useLang();
  const [rows, setRows] = useState<DeliveryInfo[] | null>(null);
  const [err, setErr] = useState("");
  const [tries, setTries] = useState(0);
  useEffect(() => {
    setRows(null);
    setErr("");
    getJson<{ deliveries: DeliveryInfo[] }>(`/api/events/${id}`)
      .then((d) => setRows(d.deliveries || []))
      .catch((e) => setErr(String((e as Error).message || e)));
  }, [id, tries]);
  if (err) return <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => setTries((n) => n + 1) }}>{t("common.loadFailed", { error: err })}</Notice>;
  if (rows === null) return <Loading small />;
  if (!rows.length) return <EmptyState small title={t("events.noDeliveries")} />;
  return (
    <div className="runs">
      {rows.map((d) => {
        const st = STATUS[d.status] ?? STATUS.pending;
        return (
          <div key={d.id} className="runrow">
            <div className="run-line">
              <span className={`status ${st.cls}`}>
                <i />
                {t(st.key)}
              </span>
              <span className="ev-target">
                {d.app} <span className="task-badge">{d.kind}</span>
                {d.path && <span className="ev-path">{d.path}</span>}
              </span>
              <span className="run-dur" title={d.nextAt ? dateTime(d.nextAt, lang) : undefined}>
                {t("events.attempts", { n: d.attempts })}
              </span>
            </div>
            {d.lastError && <div className="run-err">{d.lastError}</div>}
          </div>
        );
      })}
    </div>
  );
}

function Catalogue({ apps }: { apps: CapabilityApp[] }) {
  const { t } = useLang();
  const listed = apps.filter((a) => a.provides.length || a.publishes.length || a.consumes.length);
  if (!listed.length) return <EmptyState small title={t("events.noCatalogue")} />;
  return (
    <div className="ev-cat">
      {listed.map((a) => (
        <div key={a.app} className="ev-app">
          <div className="ev-app-name">
            {a.app}
            {a.peer && <span className="task-badge">{a.peer}</span>}
          </div>
          {a.provides.map((c) => {
            const s = a.stats?.find((x) => x.capability === c.name);
            return (
              <div key={c.name} className="ev-line" title={`${c.method} ${c.path}${c.callers ? ` · ${c.callers.join(", ")}` : ""}`}>
                <span className="task-badge ev-kind">{t("events.provides")}</span>
                <b>{c.name}</b>
                <span className="ev-desc">{c.description}</span>
                {s && <span className="ev-stat">{t("events.calls", { n: s.calls, failed: s.failures })}</span>}
              </div>
            );
          })}
          {a.publishes.map((p) => (
            <div key={p.name} className="ev-line">
              <span className="task-badge ev-kind">{t("events.publishes")}</span>
              <b>{p.name}</b>
              <span className="ev-desc">{p.description}</span>
            </div>
          ))}
          {a.consumes.map((c, i) => (
            <div key={i} className="ev-line">
              <span className="task-badge ev-kind">{t("events.consumes")}</span>
              <b>{c.event}</b>
              <span className="ev-desc">{c.kind === "task" ? t("events.viaTask", { task: c.task ?? "" }) : c.kind === "http" ? `${c.method} ${c.path}` : t("events.viaStream")}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Events and calls, a page under Settings. */
export default function Events() {
  const { lang, t } = useLang();
  const [events, setEvents] = useState<EventInfo[] | null>(null);
  const [apps, setApps] = useState<CapabilityApp[]>([]);
  const [err, setErr] = useState("");
  const [openId, setOpenId] = useState<number | null>(null);
  const [showCat, setShowCat] = useState(false);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    const load = () =>
      getJson<{ events: EventInfo[] }>("/api/events?limit=100")
        .then((d) => {
          setEvents(d.events || []);
          setErr("");
        })
        .catch((e) => setErr(String((e as Error).message || e)));
    void load();
    getJson<{ apps: CapabilityApp[] }>("/api/capabilities")
      .then((d) => setApps(d.apps || []))
      .catch(() => {});
    return pollWhileVisible(load, 30_000);
  }, [tries]);

  const providers = apps.filter((a) => a.provides.length).length;
  const publishers = apps.filter((a) => a.publishes.length).length;

  return (
    <div className="settings-detail">
      <div className="tasks" role="region" aria-label={t("events.title")}>
        <div className="task-head">
          <b>{t("events.title")}</b>
          <span className="chat-sub">{events === null ? "" : t("events.summary", { n: events.length, providers, publishers })}</span>
        </div>
        <div className="task-body">
          <section className="task-group">
            <button className="task-app ev-toggle" onClick={() => setShowCat(!showCat)}>
              <span className="svc-name">{t("events.catalogue")}</span>
              <span className="svc-port">{showCat ? "▾" : "▸"}</span>
            </button>
            {showCat && <Catalogue apps={apps} />}
          </section>
          <section className="task-group">
            <div className="task-app">
              <span className="svc-name">{t("events.recent")}</span>
            </div>
            {err && <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => setTries((n) => n + 1) }}>{t("common.loadFailed", { error: err })}</Notice>}
            {events === null && !err && <Loading />}
            {events !== null && !events.length && <EmptyState title={t("events.empty")} />}
            {(events || []).map((e) => (
              <div key={e.id} className={`taskrow ${openId === e.id ? "open" : ""}`}>
                <button className="task-main" onClick={() => setOpenId(openId === e.id ? null : e.id)} title={JSON.stringify(e.data)}>
                  <span className="task-text">
                    <span className="task-line">
                      <span className="task-name">{e.name}</span>
                      {e.peer && <span className="task-badge">{e.peer}</span>}
                      {e.hook && <span className="task-badge">{t("settings.hooks")}</span>}
                      <span className="task-sched">
                        <span title={dateTime(e.at, lang)}>{relTime(e.at, lang)}</span>
                      </span>
                    </span>
                    <span className="task-meta">
                      <span className="ev-data">{previewData(e.data)}</span>
                    </span>
                  </span>
                </button>
                {openId === e.id && (
                  <div className="task-detail">
                    <Deliveries id={e.id} />
                  </div>
                )}
              </div>
            ))}
          </section>
        </div>
      </div>
    </div>
  );
}

/** The first few fields of an event's data on one line. */
function previewData(data: Record<string, unknown>): string {
  const parts = Object.entries(data)
    .slice(0, 4)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  const s = parts.join(" · ");
  return s.length > 120 ? `${s.slice(0, 119)}…` : s;
}
