import { type ReactNode, useEffect, useRef, useState } from "react";
import { Glyph } from "../../Glyph.tsx";
import { STATUS_LETTER, splitPath } from "../../changes-rules.ts";
import { type Vars, useLang } from "../../i18n.ts";
import { pollWhileVisible } from "../../poll.ts";
import { ConfirmDialog, IconButton } from "../../Window.tsx";
import type { PanelProps } from "../DevelopPanels.tsx";
import { isRunning } from "../develop-rules.ts";
import { type HandInKind, type HandInOp, type HandInView, createPr, draftMessage, loadHandIn, pushBranch, sendCommit } from "./api.ts";
import { type InGit, canPropose, canPush, isOpen, nextStep, stillNews, tickedIn, whyKey } from "./handin-rules.ts";

/**
 * Handing in the session's work (docs/develop.md#hand-in-commit-push-pull-request): a bar with Commit,
 * Push and Create pull request, the step that comes next in the filled button, and under it the
 * form of the one that is open, or what the last one did. In the Changes tab all three; in the Pull
 * request tab (`only: "pr"`) the last two, while the branch has no open pull request. Each action
 * names the branch and commit the page showed, and a commit each file as listed: the Server refuses
 * what moved since. An action whose hooks take minutes goes on in the Server; the page asks again.
 */

type T = ReturnType<typeof useLang>["t"];
type Refusal = Error & { reason?: string };
type Form = "commit" | "pr" | null;
type PrDraft = { title: string; body: string; base: string; draft: boolean };

const RUNNING_MS = 1_500;
/** What was written and not sent, per session, so a change of tab does not lose it. */
const messages = new Map<number, string>();
const prDrafts = new Map<number, PrDraft>();
/** The operation asked for here and not seen to end, per session: it goes on while another tab is open. */
const pending = new Map<number, number>();
/** Outcomes the person put away. */
const putAway = new Set<number>();

export default function HandIn({ session, facts, reloadFacts, only, onMoved }: Pick<PanelProps, "session" | "facts" | "reloadFacts"> & { only?: "pr"; /** The files, the branch or the pull request changed: the tab reads its own again. */ onMoved: () => void }) {
  const { t } = useLang();
  const [view, setView] = useState<HandInView | null>(null);
  const [form, setForm] = useState<Form>(only ?? null);
  const [ticked, setTicked] = useState<Set<string> | null>(null);
  /** What was asked and not answered yet: the Server waits a while for a short one to end. */
  const [asking, setAsking] = useState<HandInKind | null>(null);
  const [refusal, setRefusal] = useState<{ text: string; detail?: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [, redraw] = useState(0);
  const loads = useRef(0);
  // An operation can end minutes later, when the tab shows another scope: tell it as it is then.
  const tell = useRef(onMoved);
  tell.current = onMoved;

  const load = async () => {
    const n = ++loads.current;
    try {
      const v = await loadHandIn(session.id);
      if (n !== loads.current) return;
      setView(v);
      if (v.git) setTicked((was) => (was === null ? null : tickedIn(v.files, was)));
      settle(v.op);
    } catch (e) {
      if (n === loads.current) setRefusal({ text: (e as Error).message });
    }
  };
  /** The operation this page started has ended: read again what it changed. */
  const settle = (op: HandInOp | null) => {
    const asked = pending.get(session.id);
    if (asked === undefined || op?.state === "running") return;
    const mine = op?.id === asked;
    pending.delete(session.id);
    // A Server started again in between knows nothing of it; the list just read says what is true.
    if (!mine) setRefusal({ text: t("develop.h.lost") });
    if (mine && op.state === "done") {
      // A push leaves the pull request's form open: that is the step it was for.
      setForm((was) => (was === op.kind ? (only ?? null) : was));
      if (op.kind === "commit") messages.delete(session.id);
      if (op.kind === "pr") prDrafts.delete(session.id);
    }
    reloadFacts();
    tell.current();
  };
  const moved = facts?.git ? `${facts.head}|${facts.branch}|${facts.upstream}|${facts.ahead}|${facts.changedPaths.join("\0")}|${facts.pr?.number}` : "";
  useEffect(() => void load(), [session.id, moved]);
  const running = view?.op?.state === "running";
  useEffect(() => (running ? pollWhileVisible(() => void load(), RUNNING_MS) : undefined), [running]);

  if (!view?.git) return null;
  const v = view;
  const op = !refusal && stillNews(v.op, Date.now()) && v.op.branch === v.branch && !putAway.has(v.op.id) && (!only || v.op.kind !== "commit") ? v.op : null;
  const held = asking !== null || running;

  /** Start one action and show how it went; a refusal reads everything again, since what the page showed was old. */
  const start = async (kind: HandInKind, act: () => Promise<HandInOp>) => {
    setAsking(kind);
    setRefusal(null);
    try {
      pending.set(session.id, (await act()).id);
    } catch (e) {
      const { reason, message } = e as Refusal;
      const key = whyKey(reason);
      setRefusal(key ? { text: t(key), detail: message } : { text: message });
      if (reason === "changed" || reason === "moved") (reloadFacts(), tell.current());
    }
    await load();
    setAsking(null);
  };
  const seen = { branch: v.branch ?? "", head: v.head };
  const push = (toDefault: boolean) => start("push", () => pushBranch(session.id, { ...seen, toDefault }));
  const askPush = () => (v.remote?.isDefault ? setConfirming(true) : void push(false));
  // The remote says it is its default branch, which nothing here knew: ask now.
  const remoteSaysDefault = op?.kind === "push" && op.reason === "default-branch";

  const step = nextStep(v);
  const openCommit = () => {
    setTicked(tickedIn(v.files, null));
    setForm(form === "commit" ? null : "commit");
  };
  const n = v.files.length + v.more;
  const ahead = v.remote?.ahead ?? 0;
  const tone = (kind: typeof step) => `btn2 sm${step === kind ? " primary" : ""}`;
  return (
    <section className="dp-hand" aria-label={t("develop.h.label")}>
      <div className="dp-hand-bar">
        {!only && (
          <button type="button" className={tone("commit")} aria-expanded={form === "commit"} disabled={!v.branch || !n || held} onClick={openCommit}>
            {!n ? t("develop.h.nothing") : n === 1 ? t("develop.h.commitOne") : t("develop.h.commitN", { n })}
          </button>
        )}
        {v.remote && (!only || canPush(v)) && (
          <button type="button" className={tone("push")} disabled={!canPush(v) || held} title={v.remote.url} onClick={askPush}>
            {!canPush(v) ? t("develop.h.pushed") : ahead === 0 ? t("develop.h.pushBranch") : ahead === 1 ? t("develop.h.pushOne") : t("develop.h.pushN", { n: ahead })}
          </button>
        )}
        {!only && v.pr && isOpen(v.pr) && <a className="dp-hand-pr" href={v.pr.url} target="_blank" rel="noreferrer">{t("develop.h.prOpen", { n: v.pr.number })}</a>}
        {!only && canPropose(v) && (
          <button type="button" className={tone("pr")} aria-expanded={form === "pr"} disabled={held} onClick={() => setForm(form === "pr" ? null : "pr")}>
            {t("develop.h.pr")}
          </button>
        )}
      </div>
      {(!only || !v.remote || canPush(v)) && <p className="dp-hand-where">
        {!v.branch ? t("develop.h.detached") : !v.remote ? t("develop.h.noRemote") : t("develop.h.to", { to: `${v.remote.name}/${v.branch}` })}
        {v.remote && v.remote.behind > 0 && <span className="dp-hand-warn"> {t(v.remote.behind === 1 ? "develop.h.behindOne" : "develop.h.behind", { n: v.remote.behind })}</span>}
      </p>}
      {asking && <Running t={t} kind={asking} />}
      {op && !asking && <Outcome t={t} op={op} onClose={() => (putAway.add(op.id), redraw((x) => x + 1))} onConfirm={remoteSaysDefault ? () => setConfirming(true) : undefined} />}
      {refusal && <p className="chg-note err" role="alert" title={refusal.detail}>{refusal.text}</p>}
      {!only && form === "commit" && v.branch && n > 0 && (
        <CommitForm
          t={t}
          view={v}
          session={session.id}
          working={isRunning(session)}
          held={held}
          ticked={ticked ?? new Set()}
          onTick={setTicked}
          onCancel={() => setForm(null)}
          onCommit={(message) => void start("commit", () => sendCommit(session.id, { ...seen, message, files: v.files.filter((f) => ticked?.has(f.path)).map(({ path, stamp }) => ({ path, stamp })) }))}
        />
      )}
      {form === "pr" && canPropose(v) && <PrForm key={v.branch} t={t} view={v} session={session.id} held={held} onCancel={only ? undefined : () => setForm(null)} onCreate={(d) => void start("pr", () => createPr(session.id, { ...seen, ...d }))} />}
      {only && v.branch && !canPropose(v) && !isOpen(v.pr) && <p className="develop-quiet dp-small">{t(v.remote?.isDefault ? "develop.h.prOnDefault" : v.remote ? "develop.h.why.noCommits" : "develop.h.why.noRemote")}</p>}
      {confirming && v.remote && (
        <ConfirmDialog
          title={t("develop.h.defaultTitle", { branch: v.branch ?? "" })}
          body={t("develop.h.defaultBody", { branch: v.branch ?? "", remote: v.remote.name, url: v.remote.url })}
          confirmLabel={t("develop.h.defaultGo", { branch: v.branch ?? "" })}
          onCancel={() => setConfirming(false)}
          onConfirm={() => (setConfirming(false), void push(true))}
        />
      )}
    </section>
  );
}

const RUN_KEY = { commit: "develop.h.run.commit", push: "develop.h.run.push", pr: "develop.h.run.pr" } as const;
const FAIL_KEY = { commit: "develop.h.fail.commit", push: "develop.h.fail.push", pr: "develop.h.fail.pr" } as const;

function Running({ t, kind, output }: { t: T; kind: HandInKind; output?: string }) {
  return (
    <div className="dp-hand-op running" role="status">
      <div className="dp-hand-op-head"><p>{t(RUN_KEY[kind])}</p></div>
      {kind !== "pr" && <p className="develop-quiet dp-small">{t("develop.h.slow")}</p>}
      {output && <pre className="dp-hand-out" tabIndex={0}>{output}</pre>}
    </div>
  );
}

/** The last operation: that it runs, what it did, or why it did not, with what git and the hooks printed. */
function Outcome({ t, op, onClose, onConfirm }: { t: T; op: HandInOp; onClose: () => void; onConfirm: (() => void) | undefined }) {
  const key = whyKey(op.reason);
  if (op.state === "running") return <Running t={t} kind={op.kind} output={op.output} />;
  let text: ReactNode;
  if (op.state === "failed") text = <><b>{t(FAIL_KEY[op.kind])}</b> {key ? t(key) : op.error}</>;
  else if (op.commit) text = t(op.commit.files === 1 ? "develop.h.done.commitOne" : "develop.h.done.commit", { n: op.commit.files, sha: op.commit.sha.slice(0, 7), subject: op.commit.subject });
  else if (op.push) text = t("develop.h.done.push", { to: `${op.push.remote}/${op.push.branch}` });
  else text = t("develop.h.done.pr");
  const extra = op.commit?.extra ?? [];
  return (
    <div className={`dp-hand-op ${op.state}`} role={op.state === "failed" ? "alert" : "status"}>
      <div className="dp-hand-op-head">
        <p>
          {text}
          {op.pr && <> <a href={op.pr.url} target="_blank" rel="noreferrer">{op.pr.number === null ? op.pr.url : `#${op.pr.number}`}</a></>}
        </p>
        <IconButton icon="close" label={t("common.close")} onClick={onClose} />
      </div>
      {extra.length > 0 && <p className="dp-hand-warn dp-small">{t("develop.h.extra", { files: extra.slice(0, 8).join(", ") + (extra.length > 8 ? " …" : "") })}</p>}
      {op.output && op.state === "failed" && (
        <details open={op.reason === "hook" || op.reason === "refused" || op.reason === "error"}>
          <summary>{t("develop.h.output")}</summary>
          <pre className="dp-hand-out" tabIndex={0}>{op.output}</pre>
        </details>
      )}
      {onConfirm && <button type="button" className="btn2 sm" onClick={onConfirm}>{t("develop.h.defaultAsk")}</button>}
    </div>
  );
}

function CommitForm({ t, view, session, working, held, ticked, onTick, onCancel, onCommit }: { t: T; view: InGit; session: number; working: boolean; held: boolean; ticked: Set<string>; onTick: (s: Set<string>) => void; onCancel: () => void; onCommit: (message: string) => void }) {
  const [message, setMessage] = useState(messages.get(session) ?? "");
  const [drafting, setDrafting] = useState(false);
  const [err, setErr] = useState("");
  const all = useRef<HTMLInputElement>(null);
  const write = (s: string) => (messages.set(session, s), setMessage(s));
  const some = ticked.size > 0 && ticked.size < view.files.length;
  useEffect(() => void (all.current && (all.current.indeterminate = some)), [some]);
  const tick = (path: string, on: boolean) => {
    const next = new Set(ticked);
    if (on) next.add(path);
    else next.delete(path);
    onTick(next);
  };
  const draft = () => {
    setDrafting(true);
    setErr("");
    draftMessage(session, [...ticked])
      // What the person typed meanwhile stays.
      .then((m) => !messages.get(session)?.trim() && write(m), (e: Error) => setErr(t("develop.h.draftFailed", { error: e.message })))
      .finally(() => setDrafting(false));
  };
  const blocked = view.blocked;
  const ready = !held && !blocked && ticked.size > 0 && !!message.trim();
  const id = `dp-hand-msg-${session}`;
  return (
    <div className="dp-hand-form">
      {blocked && <p className="develop-err" role="alert">{t(blocked === "conflicts" ? "develop.h.blocked.conflicts" : "develop.h.blocked.unfinished", { what: blocked })}</p>}
      {working && <p className="dp-hand-warn dp-small">{t("develop.h.working")}</p>}
      <fieldset className="dp-hand-files">
        <legend className="sr-only">{t("develop.h.files")}</legend>
        <label className="dp-hand-file all">
          <input ref={all} type="checkbox" checked={ticked.size === view.files.length} onChange={(e) => onTick(e.target.checked ? tickedIn(view.files, null) : new Set())} />
          <span>{t("develop.h.picked", { n: ticked.size, all: view.files.length })}</span>
        </label>
        <ul>
          {view.files.map((f) => {
            const { dir, name } = splitPath(f.path);
            return (
              <li key={f.path}>
                <label className="dp-hand-file" title={f.path}>
                  <input type="checkbox" checked={ticked.has(f.path)} onChange={(e) => tick(f.path, e.target.checked)} />
                  <span className={`chg-st ${f.status}`}>{STATUS_LETTER[f.status]}</span>
                  <span className="chg-fname"><span className="chg-dir">{dir}</span>{name}</span>
                  {f.untracked && <span className="chg-tag">{t("changes.untracked")}</span>}
                </label>
              </li>
            );
          })}
        </ul>
        {view.more > 0 && <p className="dp-hand-warn dp-small">{t("develop.h.more", { n: view.more })}</p>}
      </fieldset>
      <div className="dp-hand-label">
        <label htmlFor={id}>{t("develop.h.message")}</label>
        {view.canDraft && <button type="button" className={`btn2 sm ghost${drafting ? " busy" : ""}`} disabled={drafting || !ticked.size || !!message.trim()} title={t("develop.h.draftHint")} onClick={draft}>{t(drafting ? "develop.h.drafting" : "develop.h.draft")}</button>}
      </div>
      <textarea
        id={id}
        className="field"
        rows={3}
        value={message}
        placeholder={t("develop.h.messageHint")}
        onChange={(e) => write(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && ready) (e.preventDefault(), onCommit(message));
        }}
      />
      {err && <p className="chg-note err" role="alert">{err}</p>}
      <div className="chg-actions">
        <button type="button" className="btn2 sm" onClick={onCancel}>{t("common.cancel")}</button>
        <button type="button" className="btn2 sm primary" disabled={!ready} onClick={() => onCommit(message)}>{t("develop.h.commit")}</button>
      </div>
    </div>
  );
}

function PrForm({ t, view, session, held, onCancel, onCreate }: { t: T; view: InGit; session: number; held: boolean; onCancel: (() => void) | undefined; onCreate: (d: PrDraft) => void }) {
  const { propose } = view;
  // Filled in from the commits until the person writes: a commit made meanwhile changes the offer.
  const [own, setOwn] = useState<PrDraft | null>(prDrafts.get(session) ?? null);
  const d = own ?? { title: propose.title, body: propose.body, base: propose.base ?? "", draft: false };
  const set = (part: Partial<PrDraft>) => {
    const next = { ...d, ...part };
    prDrafts.set(session, next);
    setOwn(next);
  };
  const unpushed = canPush(view);
  const id = `dp-hand-pr-${session}`;
  const vars: Vars = { n: view.files.length };
  return (
    <div className="dp-hand-form">
      <div className="dp-hand-label"><label htmlFor={`${id}-title`}>{t("develop.h.prTitle")}</label></div>
      <input id={`${id}-title`} className="field sm" value={d.title} maxLength={256} onChange={(e) => set({ title: e.target.value })} />
      <div className="dp-hand-label"><label htmlFor={`${id}-base`}>{t("develop.h.prBase")}</label></div>
      <div className="dp-hand-into">
        <select id={`${id}-base`} className="field sm" value={d.base} onChange={(e) => set({ base: e.target.value })}>
          {[...new Set([...(d.base ? [d.base] : [""]), ...propose.bases])].map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
        <span className="develop-quiet dp-small"><Glyph name="branch" size={11} /> {view.branch}</span>
      </div>
      <div className="dp-hand-label"><label htmlFor={`${id}-body`}>{t("develop.h.prBody")}</label></div>
      <textarea id={`${id}-body`} className="field" rows={5} value={d.body} onChange={(e) => set({ body: e.target.value })} />
      <label className="dp-hand-file">
        <input type="checkbox" checked={d.draft} onChange={(e) => set({ draft: e.target.checked })} />
        <span>{t("develop.h.prDraft")}</span>
      </label>
      {view.files.length > 0 && <p className="dp-hand-warn dp-small">{t(view.files.length === 1 ? "develop.h.prUncommittedOne" : "develop.h.prUncommitted", vars)}</p>}
      {unpushed && <p className="dp-hand-warn dp-small">{t("develop.h.why.notPushed")}</p>}
      <div className="chg-actions">
        {onCancel && <button type="button" className="btn2 sm" onClick={onCancel}>{t("common.cancel")}</button>}
        <button type="button" className="btn2 sm primary" disabled={held || unpushed || !d.title.trim() || !d.base} onClick={() => onCreate(d)}>{t("develop.h.prCreate")}</button>
      </div>
    </div>
  );
}
