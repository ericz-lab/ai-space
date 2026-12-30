import { type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import { markOfIcon } from "../../space/agents/builtin-marks.ts";
import { LEVELS, type Level, type PermissionsView, type Policy, type PolicyRow, type PolicySubject, type ResolvedPolicy, SWITCHES, SWITCH_VALUES, type Scope, type SwitchValue } from "../../space/permissions/types.ts";
import type { TalkGrantsView } from "../../space/talks/types.ts";
import { getJson, sendJson } from "../api.ts";
import { SearchField, segStep } from "../Controls.tsx";
import { Glyph } from "../Glyph.tsx";
import { type Key, type Lang, localized, searchText, useLang } from "../i18n.ts";
import { Loading, Notice } from "../States.tsx";
import { Icon } from "../Tiles.tsx";
import { ConfirmDialog } from "../Window.tsx";
import { imeKey } from "../ime-keys.ts";
import { ShellContext } from "./context.ts";
import { AgentGlyph } from "./entries.tsx";
import { micGrants, setMicGrant } from "./mic-grants.ts";
import { FIELDS, type Field, above, changed, inPlace, plainRow, scopeKey, setsNothing, shown } from "./perms-rules.ts";

/**
 * Settings › Permissions (docs/permissions.md): the Space's level and three switches, and the agents,
 * apps and projects that differ. A change shows at once and is saved behind it; one that fails goes
 * back, with the reason where it was made. The window around it draws the title.
 */

const SPACE: Scope = { kind: "space", ref: "" };
/** The steps of the default mode's scale. Full is not one of them: it has a switch that warns first. */
const STEPS = ["plan", "ask", "edit"] as const satisfies readonly Level[];
const FIELD_KEY: Record<Field, Key> = { level: "perms.level", children: "perms.children", apps: "perms.apps", machines: "perms.machines" };
const LEVEL_KEY: Record<Level, Key> = { plan: "perms.level.plan", ask: "perms.level.ask", edit: "perms.level.edit", full: "perms.level.full" };
const SAYS_KEY: Record<Level, Key> = { plan: "perms.says.plan", ask: "perms.says.ask", edit: "perms.says.edit", full: "perms.says.full" };
const VALUE_KEY = { allow: "perms.allow", ask: "perms.ask", off: "perms.off" } as const satisfies Record<string, Key>;
const SHORT_KEY = { children: "perms.children.short", apps: "perms.apps.short", machines: "perms.machines.short" } as const satisfies Record<string, Key>;
const KIND_KEY = { agent: "perms.agent", app: "perms.app", project: "perms.project" } as const satisfies Record<string, Key>;

type T = ReturnType<typeof useLang>["t"];
type Change = (subject: PolicySubject | null, patch: Partial<Policy>) => void;

const valueWord = (t: T, field: Field, values: ResolvedPolicy): string => t(field === "level" ? LEVEL_KEY[values.level] : VALUE_KEY[values[field]]);

export default function Permissions() {
  const { t } = useLang();
  const [view, setView] = useState<PermissionsView | null>(null);
  const [unloaded, setUnloaded] = useState("");
  const load = useCallback(() => {
    setUnloaded("");
    getJson<PermissionsView>("/api/permissions").then(setView, (e: Error) => setUnloaded(e.message));
  }, []);
  useEffect(load, [load]);
  if (view) return <PermissionsPage start={view} />;
  return unloaded ? <Notice tone="danger" action={{ label: t("common.retry"), onClick: load }}>{unloaded}</Notice> : <Loading />;
}

/** The page over a loaded view; `save` is replaced in tests. */
export function PermissionsPage({ start, save = (scope, policy) => sendJson<PermissionsView>("PUT", "/api/permissions", { scope, policy }) }: {
  start: PermissionsView;
  save?: (scope: Scope, policy: Partial<Policy>) => Promise<PermissionsView>;
}) {
  const { t } = useLang();
  const [view, setView] = useState(start);
  const [failed, setFailed] = useState<{ key: string; error: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  // Picked in the search, or every value just taken back: a row while it is open, with nothing of its own.
  const [draft, setDraft] = useState<PolicySubject | null>(null);
  const [adding, setAdding] = useState(false);
  const saved = useRef(start);
  const last = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());

  const change: Change = (subject, patch) => {
    const n = ++last.current;
    const scope = subject?.scope ?? SPACE;
    const key = scopeKey(scope);
    setFailed(null);
    setView((v) => changed(v, subject, patch, new Date()));
    // One at a time, in the order they were made; only the last answer is shown.
    queue.current = queue.current.then(() => save(scope, patch)).then(
      (v) => {
        saved.current = v;
        if (n === last.current) setView((now) => inPlace(now, v));
      },
      (e: Error) => {
        setFailed({ key, error: e.message });
        if (n === last.current) setView((now) => inPlace(now, saved.current));
      },
    );
  };

  const problem = (key: string) => failed?.key === key && <Notice tone="danger">{t("perms.notSaved", { error: failed.error })}</Notice>;
  const drafted = draft && !view.exceptions.some((e) => scopeKey(e.scope) === scopeKey(draft.scope)) ? plainRow(view, draft) : null;
  const rows = drafted ? [...view.exceptions, drafted] : view.exceptions;
  const toggle = (row: PolicyRow) => {
    const key = scopeKey(row.scope);
    if (drafted) setDraft(null);
    setOpen(open === key ? null : key);
  };

  return (
    <div className="pm">
      <DefaultMode value={view.space.level} onPick={(level) => change(null, { level })} />
      {problem(scopeKey(SPACE))}

      <h4 className="pm-head">{t("perms.switches")}</h4>
      <div className="pm-list">
        {SWITCHES.map((name) => (
          <div key={name} className="pm-row">
            <span className="pm-text">
              <span className="pm-name">{t(FIELD_KEY[name])}</span>
              <span className="pm-sub">{name === "machines" ? view.machines.join(" · ") || t("perms.machines.none") : t(name === "apps" ? "perms.apps.sub" : "perms.children.sub")}</span>
            </span>
            <Pick label={t(FIELD_KEY[name])} value={view.space[name]} options={SWITCH_VALUES.map((v) => [v, t(VALUE_KEY[v])])} onPick={(v) => change(null, { [name]: v })} />
          </div>
        ))}
      </div>

      <AppTalks subjects={[...view.exceptions, ...view.choices]} />
      <AppMics subjects={[...view.exceptions, ...view.choices]} />

      <h4 className="pm-head">{t("perms.exceptions")}</h4>
      {rows.length > 0 && (
        <ul className="pm-list">
          {rows.map((row) => {
            const key = scopeKey(row.scope);
            return (
              <Exception
                key={key}
                row={row}
                view={view}
                open={open === key}
                onToggle={() => toggle(row)}
                onChange={(patch) => {
                  // The row the person is in stays while it is open, also with its last own value taken back.
                  setDraft(row);
                  change(row, patch);
                }}
                onReset={() => {
                  setDraft(null);
                  setOpen(null);
                  if (!setsNothing(row.policy)) change(row, { level: null, children: null, apps: null, machines: null });
                }}
              >
                {problem(key)}
              </Exception>
            );
          })}
        </ul>
      )}
      {/* A row that was taken away and could not be saved comes back with its error; one that is gone shows it here. */}
      {failed && failed.key !== scopeKey(SPACE) && !rows.some((r) => scopeKey(r.scope) === failed.key) && problem(failed.key)}
      {adding ? (
        <Adding
          choices={view.choices}
          onClose={() => setAdding(false)}
          onPick={(s) => {
            setAdding(false);
            setDraft(s);
            setOpen(scopeKey(s.scope));
          }}
        />
      ) : (
        <button type="button" className="btn2 sm pm-add" onClick={() => setAdding(true)}>
          <Glyph name="plus" size={12} weight={1.6} />
          {t("perms.add")}
        </button>
      )}
    </div>
  );
}

/** The apps that ever asked for the microphone (docs/permissions.md#the-microphone), each with the person's word on it. */
function AppMics({ subjects }: { subjects: PolicySubject[] }) {
  const { t, lang } = useLang();
  const listed = useContext(ShellContext)?.apps;
  const [apps, setApps] = useState<{ app: string; value: SwitchValue }[]>([]);
  const [failed, setFailed] = useState("");
  const load = () => micGrants().then((v) => setApps(v.apps));
  useEffect(() => void load().catch((e: Error) => setFailed(e.message)), []);
  if (!apps.length) return failed ? <Notice tone="danger">{failed}</Notice> : null;
  const pick = (app: string, value: SwitchValue) => {
    setFailed("");
    setApps((all) => all.map((a) => (a.app === app ? { app, value } : a)));
    setMicGrant(app, value).then((v) => setApps(v.apps), (e: Error) => (setFailed(t("perms.notSaved", { error: e.message })), void load().catch(() => {})));
  };
  const subjectOf = (app: string): PolicySubject => {
    const scope: Scope = { kind: "app", ref: app };
    const a = listed?.find((x) => x.id === app);
    if (a) return { scope, title: a.title, icon: a.icon ?? null, ...(a.i18n ? { i18n: a.i18n } : {}), ...(a.peer ? { machine: a.peer } : {}) };
    return subjects.find((s) => scopeKey(s.scope) === scopeKey(scope)) ?? { scope, title: app, icon: null };
  };
  return (
    <>
      <h4 className="pm-head">{t("mic.settings")}</h4>
      <div className="pm-list">
        {apps.map(({ app, value }) => {
          const subject = subjectOf(app);
          return (
            <div key={app} className="pm-row">
              <Who subject={subject} sub={t("mic.settings.app")} />
              <Pick label={`${localized(lang, subject).title}: ${t("mic.settings")}`} value={value} options={SWITCH_VALUES.map((v) => [v, t(VALUE_KEY[v])])} onPick={(v) => pick(app, v)} />
            </div>
          );
        })}
      </div>
      {failed && <Notice tone="danger">{failed}</Notice>}
    </>
  );
}

/** The apps that ever asked to start a conversation (docs/talks.md): each one's word, and one for each project's folder. */
function AppTalks({ subjects }: { subjects: PolicySubject[] }) {
  const { t, lang } = useLang();
  const [apps, setApps] = useState<TalkGrantsView["apps"]>([]);
  const [failed, setFailed] = useState("");
  const load = () => getJson<TalkGrantsView>("/api/permissions/talks").then((v) => setApps(v.apps));
  useEffect(() => void load().catch((e: Error) => setFailed(e.message)), []);
  if (!apps.length) return failed ? <Notice tone="danger">{failed}</Notice> : null;
  const pick = (app: string, project: number | null, value: SwitchValue) => {
    setFailed("");
    setApps((all) => all.map((a) => (a.app === app ? { ...a, grants: a.grants.map((g) => ((g.project?.id ?? null) === project ? { ...g, value } : g)) } : a)));
    sendJson<TalkGrantsView>("PUT", "/api/permissions/talks", { app, project, value }).then((v) => setApps(v.apps), (e: Error) => (setFailed(t("perms.notSaved", { error: e.message })), void load().catch(() => {})));
  };
  return (
    <>
      <h4 className="pm-head">{t("perms.talks")}</h4>
      <div className="pm-list">
        {apps.map(({ app, grants }) => {
          const subject: PolicySubject = subjects.find((s) => s.scope.kind === "app" && s.scope.ref === app) ?? { scope: { kind: "app", ref: app }, title: app, icon: null };
          const name = localized(lang, subject).title;
          // Off is off in every folder too.
          return (grants[0]?.value === "off" ? grants.slice(0, 1) : grants).map(({ project, value }) => {
            const label = project ? t("perms.talks.folder", { app: name }) : t("perms.talks.start");
            return (
              <div key={`${app} ${project?.id ?? ""}`} className={`pm-row${project ? " pm-under" : ""}`}>
                <Who subject={project ? { scope: { kind: "project", ref: String(project.id) }, title: project.name, icon: null } : subject} sub={label} />
                <Pick label={`${project?.name ?? name}: ${label}`} value={value} options={SWITCH_VALUES.map((v) => [v, t(VALUE_KEY[v])])} onPick={(v) => pick(app, project?.id ?? null, v)} />
              </div>
            );
          });
        })}
      </div>
      {failed && <Notice tone="danger">{failed}</Notice>}
    </>
  );
}

/** The Space's level: three steps, and Full as a switch of its own, which says what it means before it is on. */
function DefaultMode({ value, onPick }: { value: Level; onPick: (level: Level) => void }) {
  const { t } = useLang();
  const [asking, setAsking] = useState(false);
  const full = value === "full";
  // What the switch goes back to: the step chosen before, or the one a Space comes with.
  const before = useRef<Level>("ask");
  if (!full) before.current = value;
  const at = full ? -1 : STEPS.indexOf(value);
  return (
    <>
      <h4 className="pm-head" id="pm-default">{t("perms.default")}</h4>
      <p className="pm-lead">{t("perms.default.sub")}</p>
      <div
        role="radiogroup"
        aria-labelledby="pm-default"
        aria-describedby="pm-says"
        className={`seg stretch pm-scale${full ? " over" : ""}`}
        onKeyDown={(e) => {
          const key = e.key === "ArrowUp" ? "ArrowLeft" : e.key === "ArrowDown" ? "ArrowRight" : e.key;
          const to = segStep(key, Math.max(at, 0), STEPS.length);
          const level = to === null ? undefined : STEPS[to];
          if (!level) return;
          e.preventDefault();
          e.currentTarget.querySelectorAll("button")[STEPS.indexOf(level)]?.focus();
          onPick(level);
        }}
      >
        {STEPS.map((l, i) => (
          <button key={l} type="button" role="radio" aria-checked={l === value} tabIndex={i === Math.max(at, 0) ? 0 : -1} className={l === value ? "on" : undefined} onClick={() => l !== value && onPick(l)}>
            <span className="seg-label">{t(LEVEL_KEY[l])}</span>
          </button>
        ))}
      </div>
      {/* Empty while Full is on, so the switch stays where it was pressed. */}
      <p className="pm-says" id="pm-says" aria-live="polite">{full ? "" : t(SAYS_KEY[value])}</p>
      <label className="pm-row pm-full">
        <span className="pm-text">
          <span className="pm-name">{t("perms.full")}</span>
          <span className={`pm-sub${full ? " full" : ""}`}>{t("perms.says.full")}</span>
        </span>
        <input type="checkbox" role="switch" className="switch" checked={full} onChange={() => (full ? onPick(before.current) : setAsking(true))} />
      </label>
      {asking && (
        <ConfirmDialog
          title={t("perms.full.ask")}
          body={t("perms.full.warning")}
          confirmLabel={t("perms.full.on")}
          danger
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            onPick("full");
          }}
        />
      )}
    </>
  );
}

/** A value on the right of its row: the system's own list, drawn as the word and a chevron. */
function Pick<V extends string>({ label, value, options, onPick, quiet }: { label: string; value: V; options: (readonly [V, string])[]; onPick: (value: V) => void; quiet?: boolean }) {
  return (
    <span className={`pm-pick${quiet ? " quiet" : ""}`}>
      <select
        aria-label={label}
        value={value}
        onChange={(e) => {
          const picked = options.find(([v]) => v === e.target.value);
          if (picked) onPick(picked[0]);
        }}
      >
        {options.map(([v, word]) => (
          <option key={v} value={v}>{word}</option>
        ))}
      </select>
      <Glyph name="chevron" size={12} weight={1.5} />
    </span>
  );
}

function Exception({ row, view, open, onToggle, onChange, onReset, children }: {
  row: PolicyRow;
  view: PermissionsView;
  open: boolean;
  onToggle: () => void;
  onChange: (patch: Partial<Policy>) => void;
  onReset: () => void;
  children: ReactNode;
}) {
  const { t, lang } = useLang();
  const body = useRef<HTMLDivElement>(null);
  const isNew = setsNothing(row.policy);
  const main = shown(row.policy);
  // A row just picked in the search opens on its first value.
  const focusNew = useRef(open && isNew);
  useEffect(() => {
    if (focusNew.current) body.current?.querySelector("select")?.focus();
    focusNew.current = false;
  }, []);
  const up = above(view, row.scope);
  const whose = (field: Field): string => {
    const from = up.from[field];
    const s = from.kind === "space" ? undefined : [...view.exceptions, ...view.choices].find((x) => scopeKey(x.scope) === scopeKey(from));
    const name = s ? localized(lang, s).title : t("perms.space");
    // Chinese sets a Latin name off with spaces.
    return lang === "zh" ? name.replace(/^([!-~])/, " $1").replace(/([!-~])$/, "$1 ") : name;
  };
  const bodyId = `pm-${scopeKey(row.scope).replace(/[^\w-]/g, "-")}`;
  return (
    <li className={`pm-item${open ? " open" : ""}`}>
      <button type="button" className="pm-row pm-toggle" aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={onToggle}>
        <Who subject={row} sub={isNew ? t(KIND_KEY[row.scope.kind === "space" ? "app" : row.scope.kind]) : origin(t, lang, row)} />
        {main && (
          <span className="pm-value">
            {main.field === "level" ? valueWord(t, "level", row.resolved) : t("perms.short", { what: t(SHORT_KEY[main.field]), value: valueWord(t, main.field, row.resolved) })}
            {main.more > 0 && <span className="pm-more">+{main.more}</span>}
          </span>
        )}
        <Glyph name="chevron" size={12} weight={1.5} className="pm-chevron" />
      </button>
      {children}
      {open && (
        <div className="pm-body" id={bodyId} ref={body}>
          {FIELDS.map((field) => {
            const own = row.policy[field];
            const label = t(FIELD_KEY[field]);
            const as: readonly ["", string] = ["", t("perms.as", { who: whose(field), value: valueWord(t, field, up) })];
            return (
              <div key={field} className="pm-row">
                <span className="pm-text">
                  <span className="pm-name">{label}</span>
                  {field === "level" && own === "full" && <span className="pm-sub full">{t("perms.says.full")}</span>}
                </span>
                {field === "level" ? (
                  <Pick label={label} quiet={own === null} value={row.policy.level ?? ""} options={[as, ...LEVELS.map((l) => [l, t(LEVEL_KEY[l])] as const)]} onPick={(v) => onChange({ level: v || null })} />
                ) : (
                  <Pick label={label} quiet={own === null} value={row.policy[field] ?? ""} options={[as, ...SWITCH_VALUES.map((v) => [v, t(VALUE_KEY[v])] as const)]} onPick={(v) => onChange({ [field]: v || null })} />
                )}
              </div>
            );
          })}
          <button type="button" className="linkbtn pm-reset" onClick={onReset}>{t("perms.reset")}</button>
        </div>
      )}
    </li>
  );
}

/** Where a row's values come from: the person, on this page or by an answer, or the team. */
function origin(t: T, lang: Lang, row: PolicyRow): string {
  if (!row.changed) return t("perms.team");
  if (row.changed.by === "answer") return t("perms.answered");
  return t("perms.changed", { date: new Date(row.changed.at).toLocaleDateString(lang, { month: lang === "zh" ? "long" : "short", day: "numeric" }) });
}

/** An agent in a circle, an app or a project in a square, with its name and the machine it is on. */
function Who({ subject, sub }: { subject: PolicySubject; sub: string }) {
  const { lang } = useLang();
  const { title } = localized(lang, subject);
  const mark = markOfIcon(subject.icon);
  return (
    <>
      <span className={`pm-icon ${subject.scope.kind}`} aria-hidden="true">
        {subject.scope.kind === "project" ? <Glyph name="branch" size={14} /> : mark ? <AgentGlyph name={mark} /> : <Icon icon={subject.icon ?? ""} fallback={[...title][0] ?? ""} />}
      </span>
      <span className="pm-text">
        <span className="pm-name">
          {title}
          {subject.machine && <span className="pm-machine">{subject.machine}</span>}
        </span>
        <span className="pm-sub">{sub}</span>
      </span>
    </>
  );
}

/** "Add an exception": a search over everything that goes with the Space. */
function Adding({ choices, onPick, onClose }: { choices: PolicySubject[]; onPick: (s: PolicySubject) => void; onClose: () => void }) {
  const { t } = useLang();
  const [text, setText] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = choices.filter((c) => {
    const all = `${searchText(c)} ${c.scope.ref}`.toLowerCase();
    return words.every((w) => all.includes(w));
  });
  // The list's own buttons, moved between with ↑ and ↓ from the field on.
  const step = (e: React.KeyboardEvent, by: 1 | -1) => {
    const stops = [...(box.current?.querySelectorAll<HTMLElement>("input, .pm-choice") ?? [])];
    const to = stops[stops.indexOf(document.activeElement as HTMLElement) + by];
    e.preventDefault();
    to?.focus();
  };
  return (
    <div
      className="pm-adding"
      ref={box}
      onKeyDown={(e) => {
        if (imeKey(e)) return;
        if (e.key === "ArrowDown") step(e, 1);
        else if (e.key === "ArrowUp") step(e, -1);
        else if (e.key === "Escape" && !e.defaultPrevented) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="pm-find">
        <SearchField autoFocus value={text} onChange={setText} label={t("perms.find")} onKeyDown={(e) => { if (e.key === "Enter" && !imeKey(e) && found[0]) { e.preventDefault(); onPick(found[0]); } }} />
        <button type="button" className="btn2 sm" onClick={onClose}>{t("common.cancel")}</button>
      </div>
      {found.length > 0 ? (
        <ul className="pm-choices">
          {found.map((c) => (
            <li key={scopeKey(c.scope)}>
              <button type="button" className="pm-choice" onClick={() => onPick(c)}>
                <Who subject={c} sub={t(KIND_KEY[c.scope.kind === "space" ? "app" : c.scope.kind])} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="pm-none">{t("perms.none")}</p>
      )}
    </div>
  );
}
