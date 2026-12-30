import { useEffect, useRef, useState } from "react";
import type { PendingRequest } from "../space/notify/reply.ts";
import type { ApprovalScope } from "../space/runtimes/types.ts";
import { type InboxItem, type InboxReplyView, type InboxSummary, type InboxThreadView, getJson, sendJson } from "./api.ts";
import { relTime } from "./format.ts";
import type { ChatStep } from "../space/agents/steps.ts";
import { ApprovalStep, QuestionStep } from "./ChatWork.tsx";
import { useDirectHref } from "./direct.ts";
import { type Key, useLang } from "./i18n.ts";
import { submitsChat } from "./ime-keys.ts";
import { pollWhileVisible } from "./poll.ts";

/**
 * A way back from the inbox (docs/notify.md#replying-from-the-inbox), in an opened thread: the
 * sender's declared actions, and for a notification with a reply target the target now (an Orders
 * topic or a chat session, its state, Open), what it waits on (approvals and questions, answered
 * here with the chat's own cards), what was sent from the thread and how it went, and a reply box.
 * Read when the thread opens and every 10 s while it stays open. The panel draws it only for a
 * notification that has a reply target or actions.
 */

const STATE_KEY: Record<string, Key> = {
  working: "inbox.state.working",
  "needs-you": "inbox.state.needsYou",
  done: "inbox.state.done",
  failed: "inbox.state.failed",
  running: "inbox.state.running",
  idle: "inbox.state.idle",
};

export function InboxActions({ item, onDone }: { item: InboxItem; onDone: (s: InboxSummary) => void }) {
  const { lang, t } = useLang();
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  if (!item.actions?.length) return null;
  const press = (id: string) => {
    setBusy(id);
    setErr("");
    sendJson<{ summary: InboxSummary }>("POST", "/api/inbox/action", { thread: item.thread, action: id })
      .then((d) => onDone(d.summary))
      .catch((e) => setErr(String((e as Error).message || e)))
      .finally(() => setBusy(""));
  };
  return (
    <>
      {item.actions.map((a) => (
        <button key={a.id} type="button" className="btn2 sm" disabled={!!busy} onClick={() => press(a.id)}>
          {lang === "zh" && a.zh ? a.zh : a.label}
        </button>
      ))}
      {err && <small className="form-err" role="alert">{t("inbox.reply.failed", { error: err })}</small>}
    </>
  );
}

/**
 * `version` changes when something was done from the thread outside it (an action button): read it again. `draft`: the
 * reply being typed, kept by the window, since the thread is gone when its row closes.
 */
export function InboxThread({ item, appTitle, version = 0, onChange, draft: text, onDraft }: { item: InboxItem; appTitle: string; version?: number; onChange: (s: InboxSummary) => void; draft: string; onDraft: (next: (now: string) => string) => void }) {
  const { lang, t } = useLang();
  const direct = useDirectHref();
  const [view, setView] = useState<InboxThreadView | null>(null);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState("");
  const request = useRef(0);
  const load = () => {
    const mine = ++request.current;
    return getJson<InboxThreadView>(`/api/inbox/thread?thread=${encodeURIComponent(item.thread)}`)
      .then((d) => mine === request.current && setView(d))
      .catch((e) => mine === request.current && setErr(String((e as Error).message || e)));
  };
  useEffect(() => {
    void load();
    return pollWhileVisible(load, 10_000);
  }, [item.thread, item.lastAt, version]);

  const after = (p: Promise<{ summary: InboxSummary }>) =>
    p
      .then((d) => {
        onChange(d.summary);
        return null;
      })
      .catch((e) => String((e as Error).message || e))
      .finally(() => void load());

  const send = async () => {
    const words = text.trim();
    if (!words || sending) return;
    setSending(true);
    setErr("");
    const failed = await after(sendJson("POST", "/api/inbox/reply", { thread: item.thread, text: words }));
    setSending(false);
    if (failed) setErr(failed);
    // Opened again meanwhile, it may hold more than what was sent.
    else onDraft((now) => (now === text ? "" : now));
  };
  // `scope` ("Allow for this session", "Always allow") only when the request offers it.
  const answer = (p: PendingRequest, decision: "allow" | "deny", answers?: Record<string, string[]>, scope?: ApprovalScope) =>
    after(sendJson("POST", "/api/inbox/answer", { thread: item.thread, run: p.run, request: p.id, decision, ...(answers ? { answers } : {}), ...(scope ? { scope } : {}) }));

  const target = view?.target;
  const label = item.reply && t(item.reply.kind === "topic" ? "inbox.reply.topic" : item.reply.kind === "develop" ? "inbox.reply.develop" : "inbox.reply.session", { title: target?.title ?? (item.reply.kind === "topic" ? `#${item.reply.topic}` : item.reply.kind === "develop" ? `#${item.reply.session}` : item.reply.agent) });
  return (
    <div className="inbox-thread">
      {label && (
        <div className="inbox-target">
          <span className="inbox-target-name">{label}</span>
          {target?.state && <span className={`inbox-state ${target.state}`}>{STATE_KEY[target.state] ? t(STATE_KEY[target.state]!) : target.state}</span>}
          {target?.url && (
            <a className="inbox-target-open" href={direct(target.url)}>
              {t("inbox.reply.open")}
            </a>
          )}
        </div>
      )}
      {label && view && !target && <p className="task-desc">{t("inbox.reply.gone")}</p>}
      {(target?.waiting ?? []).map((p) => {
        const step = stepOf(p);
        return (
          <div key={`${p.run}:${p.id}`} className="inbox-ask">
            {p.who && <small className="inbox-who">{t("inbox.reply.asks", { who: p.who })}</small>}
            {p.questions?.length ? (
              <QuestionStep step={step} onAnswer={(answers) => answer(p, answers ? "allow" : "deny", answers ?? undefined)} />
            ) : (
              <ApprovalStep step={step} sessionScope={!!p.scopes?.includes("session")} onAnswer={(decision, scope) => answer(p, decision, undefined, scope)} />
            )}
          </div>
        );
      })}
      {!!view?.replies.length && (
        <ul className="inbox-replies">
          {view.replies.map((r) => (
            <li key={r.id} className={r.ok ? "" : "failed"}>
              <span className="inbox-reply-text">
                <b>{t("inbox.reply.you")}</b> {replyWords(r, item, lang, t)}
              </span>
              <span className="inbox-reply-result">
                {resultWords(r, appTitle, t)} · {relTime(r.at, lang)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {view?.canReply && (
        <form
          className="inbox-reply"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <textarea
            className="field sm"
            rows={2}
            value={text}
            disabled={sending}
            maxLength={4000}
            placeholder={t("inbox.reply.placeholder")}
            aria-label={t("inbox.reply.label")}
            onChange={(e) => {
              const typed = e.target.value;
              onDraft(() => typed);
            }}
            onKeyDown={(e) => {
              if (submitsChat(e)) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button type="submit" className="btn2 sm primary" disabled={sending || !text.trim()}>
            {t("inbox.reply.send")}
          </button>
        </form>
      )}
      {err && <small className="form-err" role="alert">{t("inbox.reply.failed", { error: err })}</small>}
    </div>
  );
}

/** A request the target waits on, as the chat's approval or question card draws it. */
export function stepOf(p: PendingRequest): ChatStep {
  return { id: `approval:${p.id}`, kind: "approval", name: p.tool || "tool", text: p.title, output: p.detail, state: "waiting", ...(p.body ? { body: p.body } : {}), ...(p.questions?.length ? { questions: p.questions } : {}), ...(p.zh ? { zh: p.zh } : {}), ...(p.scopes?.includes("always") ? { always: true } : {}) };
}

type T = ReturnType<typeof useLang>["t"];

export function replyWords(r: InboxReplyView, item: InboxItem, lang: string, t: T): string {
  if (r.kind === "answer" && (r.text === "allow" || r.text === "deny")) return t(r.text === "allow" ? "inbox.reply.allowed" : "inbox.reply.denied");
  if (r.kind === "answer" && r.text === "allow:session") return t("inbox.reply.allowedSession");
  if (r.kind === "answer" && r.text === "allow:always") return t("perms.alwaysAllowed");
  if (r.kind === "answer") return t("inbox.reply.answered", { text: r.text });
  if (r.kind === "action") {
    const a = item.actions?.find((x) => x.id === r.text);
    return t("inbox.reply.pressed", { action: a ? (lang === "zh" && a.zh ? a.zh : a.label) : r.text });
  }
  return r.text;
}

export function resultWords(r: InboxReplyView, app: string, t: T): string {
  if (!r.ok) return t("inbox.reply.failed", { error: r.result });
  if (r.how === "order" && r.order !== undefined) return t("inbox.reply.order", { n: r.order });
  if (r.how === "steer") return t("inbox.reply.steer");
  if (r.how === "turn") return t("inbox.reply.turn");
  if (r.how === "event") return t("inbox.reply.event", { app });
  if (r.how === "answer") return t("inbox.reply.sent");
  return r.result;
}
