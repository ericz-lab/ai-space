import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { splitChoices } from "../../space/agents/choices.ts";
import { isFields } from "../../space/decode.ts";
import type { Dock } from "../dock/core.ts";
import { addChatImages, imageURL } from "../chat-images.ts";
import { ChatCards } from "../ChatCards.tsx";
import { RunSteps } from "../ChatWork.tsx";
import { imeKey, submitsChat } from "../ime-keys.ts";
import { relTime } from "../format.ts";
import { IN_PHONE_APP } from "../front.ts";
import { useGrow } from "../grow.ts";
import { LangContext, translate, type Key as PanelKey } from "../i18n.ts";
import { routeAt } from "../run-follow.ts";
import type { VoiceNote, VoiceState } from "../voice.ts";
import { Conversation, type AiMsg, type Msg } from "./conversation.ts";
import { browserDictation, Dictation, dictationMode } from "./dictation.ts";
import { type Key, type Lang, tr } from "./i18n.ts";
import type { AssistantState } from "./queue.ts";
import {
  type Anchor, type AssistantConfig, type AssistantOptions, anchorFor, askWithin, attachOf, baseFor, type ChatImage, checkImages, chipModel,
  draftKey, type ImageProblem, type MenuItem, pageMoved, parseOptions, parseSessions, parseSpeech, readContext, type Session, type Speech,
  spliceDictation, startsOver, withoutSent, type Attach, defaultAnchor, localizeConfig,
} from "./rules.ts";

/**
 * The assistant itself (docs/assistant.md#the-widget): the header, the context bar, the messages and
 * the composer, drawn the same in the drawer and inline. The reply's steps and cards are the
 * panel's own components (ChatWork.tsx, ChatToolRow.tsx, ChatCards.tsx) with the panel's words.
 */

/** What the page tells the assistant after it started. */
export type Bus = {
  on: (fn: (ev: BusEvent) => void) => () => void;
};
export type BusEvent = { type: "page" } | { type: "selection"; text: string } | { type: "configured" } | { type: "focus" };

type Img = ChatImage & { bytes: number };

const local = (() => { try { return window.localStorage; } catch { return undefined; } })();
const readDraft = (k: string) => { try { return local?.getItem(k) ?? ""; } catch { return ""; } };
const writeDraft = (k: string, v: string) => { try { if (v) local?.setItem(k, v); else local?.removeItem(k); } catch { /* blocked */ } };
const isImg = (s?: string) => !!s && (/^(https?:)?\/\//.test(s) || s.startsWith("/") || s.startsWith("data:image/"));

/** How long the first turn waits for the page to say what it shows. */
const CONTEXT_MS = 10_000;
const ICON = {
  close: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>,
  compose: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5" /><path d="M17.5 3.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4Z" /></svg>,
  history: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6" /><path d="M3 4v4h4" /><path d="M12 7.5V12l3 2" /></svg>,
  plus: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>,
  image: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><circle cx="9" cy="10" r="1.6" /><path d="m20.5 16-5-5-8.5 8.5" /></svg>,
  mic: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M6 11v1a6 6 0 0 0 12 0v-1M12 18v3" /></svg>,
  stopMic: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" /></svg>,
  send: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" /></svg>,
  stop: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" /></svg>,
  chevron: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5" /></svg>,
  check: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>,
  page: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /></svg>,
  x: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17" /></svg>,
};

export function Assistant(props: {
  config: AssistantConfig;
  state: AssistantState;
  mode: "drawer" | "inline";
  open: boolean;
  lang: Lang;
  dock: () => Dock | null;
  bus: Bus;
  onClose: () => void;
}) {
  const { config, state, mode, open, lang, bus } = props;
  const t = (k: Key, v?: Record<string, string | number>) => tr(lang, k, v);
  const pt = (k: string, v?: Record<string, string>) => translate(lang, k as PanelKey, v);
  const ptRef = useRef(pt);
  ptRef.current = pt;
  const appTitle = lang === "zh" && config.app.zh ? config.app.zh : config.app.title;
  const shown = localizeConfig(config, lang);

  // ---- machine and model
  const [options, setOptions] = useState<AssistantOptions | null>(null);
  const [menu, setMenu] = useState(false);
  const [choiceError, setChoiceError] = useState("");
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [speech, setSpeech] = useState<Speech>(config.speech);
  const shownOnce = useRef(false);
  useEffect(() => {
    if (!(open || mode === "inline") || shownOnce.current) return;
    shownOnce.current = true;
    fetch("/_space/assistant/options").then((r) => r.json()).then((raw: unknown) => { const o = parseOptions(raw); if (o) setOptions(o); }).catch(() => {});
    fetch("/_space/assistant/speech/status").then((r) => (r.ok ? r.json() : null)).then((raw: unknown) => { if (raw) setSpeech(parseSpeech(raw)); }).catch(() => {});
  }, [open, mode]);
  const chip = options ? chipModel(options) : null;
  const machine = options?.effective.machine ?? "";
  const remote = !!chip?.remote;
  const machineName = chip?.machine ?? "";

  // ---- the conversation: one per machine it runs on; the runtime it started on is kept beside it
  const makeConv = (m: string) => new Conversation(baseFor(m), () => optionsRef.current?.effective.model ?? "", (k) => ptRef.current(k));
  const [conv, setConv] = useState(() => makeConv(""));
  const convMeta = useRef({ machine: "", runtime: "" });
  const cs = useSyncExternalStore((fn) => conv.subscribe(fn), () => conv.state);
  useEffect(() => {
    if (!options) return;
    const to = { machine: options.effective.machine, runtime: options.effective.runtime };
    if (!convMeta.current.runtime && !cs.started) convMeta.current = to;
    if (conv.base !== baseFor(to.machine)) {
      conv.detach();
      setConv(makeConv(to.machine));
      convMeta.current = to;
    }
  }, [options]);

  // ---- page context
  const [noContext, setNoContext] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [currentPage, setCurrentPage] = useState<Anchor | null>(null);
  const [pendingAttach, setPendingAttach] = useState<Attach | null>(null);
  const [offered, setOffered] = useState<string | null>(null);
  const [selectionOn, setSelectionOn] = useState(false);
  const [contextError, setContextError] = useState("");
  const [, rerender] = useState(0);
  const askPage = async (): Promise<{ anchor: Anchor; selection?: string }> => {
    const fn = state.setup().context;
    if (!fn) return { anchor: defaultAnchor(document.title) };
    return readContext(await askWithin((signal) => fn({ scope: state.scope(), signal }), CONTEXT_MS, t("contextSlow")), document.title);
  };
  useEffect(() => bus.on((ev) => {
    if (ev.type === "selection") { setOffered(ev.text.trim().slice(0, 2000)); setSelectionOn(false); }
    else if (ev.type === "configured") rerender((n) => n + 1);
    else if (ev.type === "focus") inputRef.current?.focus();
    else if (ev.type === "page") {
      setDraftKey(draftKey(config.app.name, state.scope()));
      // Only a conversation that has begun has an anchor to compare with: before it, the first turn reads the page.
      if (!conv.state.started) return;
      askPage().then((r) => { setCurrentPage(r.anchor); if (r.selection) { setOffered(r.selection); setSelectionOn(false); } }).catch(() => {});
    }
  }), [conv]);
  const moved = cs.started && pageMoved(cs.anchor, currentPage);

  // ---- the box
  const [dk, setDraftKey] = useState(() => draftKey(config.app.name, state.scope()));
  const [input, setInputRaw] = useState(() => readDraft(dk));
  const setInput = (v: string) => { setInputRaw(v); writeDraft(dk, v); };
  useEffect(() => { setInputRaw(readDraft(dk)); }, [dk]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [images, setImages] = useState<Img[]>([]);
  const [imageError, setImageError] = useState("");
  const [sending, setSending] = useState(false);
  const [stopError, setStopError] = useState("");
  const imagesOff = chip?.images === false;
  const imagesModel = chip?.model ?? (chip ? `${chip.runtime}${chip.tier ? ` · ${t(`tier.${chip.tier}` as Key)}` : ""}` : "");

  const problemText = (p: { problem: ImageProblem; name?: string }) => t(`image.${p.problem}`, { name: p.name ?? "" });
  const addImages = async (files: File[]) => {
    if (!files.length) return;
    setImageError("");
    if (imagesOff) { setImageError(t("imagesOff", { model: imagesModel })); return; }
    const problem = checkImages(files, images);
    if (problem) { setImageError(problemText(problem)); return; }
    const { added, left } = await addChatImages(files, images);
    setImages((now) => [...now, ...added.map((img) => ({ ...img, bytes: (img.data.length * 3) / 4 }))]);
    if (left.length) setImageError(t("image.read"));
  };

  // ---- dictation
  const micMode = useMemo(() => dictationMode(speech, browserDictation()), [speech]);
  const [voice, setVoice] = useState<VoiceState>("idle");
  const [voiceError, setVoiceError] = useState("");
  const [voiceNote, setVoiceNote] = useState<VoiceNote | null>(null);
  const dictation = useRef<Dictation | null>(null);
  const caret = useRef<number | null>(null);
  const voiceBusy = voice !== "idle";
  const toggleMic = () => {
    if (!micMode) return;
    if (voiceBusy) { dictation.current?.stop(); return; }
    const el = inputRef.current;
    const value = input;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    const before = value.slice(0, start);
    const after = value.slice(end);
    setVoiceError("");
    setVoiceNote(null);
    const d = (dictation.current = new Dictation(micMode, lang, (said) => {
      const r = spliceDictation(before, said, after);
      caret.current = r.caret;
      setInput(r.text);
    }, (s) => {
      setVoice(s);
      if (s === "idle") {
        if (dictation.current === d) dictation.current = null;
        const at = caret.current;
        requestAnimationFrame(() => { const box = inputRef.current; if (box) { box.focus(); if (at !== null) box.setSelectionRange(at, at); } });
      }
    }, (msg, refused) => setVoiceError(refused ? t(parent !== window ? "micRefused" : IN_PHONE_APP ? "micPhone" : "micBlocked") : t("micFailed", { msg })), setVoiceNote));
    void d.start();
  };
  useEffect(() => () => dictation.current?.dispose(), []);

  // ---- sending
  const submit = async (text = input) => {
    const message = text.trim();
    if ((!message && !images.length) || sending || voiceBusy) return;
    setContextError("");
    let context: Anchor | undefined;
    if (!conv.state.started && !noContext) {
      setSending(true);
      try {
        const r = await askPage();
        context = anchorFor(r.anchor, remote);
        if (r.selection) setOffered(r.selection);
      } catch (e) {
        // The turn is not sent: the text stays in the box, with the reason.
        setSending(false);
        setContextError(t("contextFailed", { msg: (e as Error).message || String(e) }));
        return;
      }
      setSending(false);
    } else if (!conv.state.sid && conv.state.anchor) {
      // The first turn did not make a session: the next one carries the same anchor, read once.
      context = conv.state.anchor;
    }
    const attach: Attach = {
      ...(pendingAttach?.items?.length ? { items: pendingAttach.items } : {}),
      ...(selectionOn && offered ? { selection: offered } : {}),
    };
    const turn = { message, ...(images.length ? { images: images.map(({ bytes: _b, ...img }) => img) } : {}), ...(context ? { context } : {}), ...(attach.items || attach.selection ? { attach } : {}) };
    // The page may have taken a while to answer: only what was sent leaves the box.
    if (text === input) {
      setInputRaw((now) => withoutSent(now, text));
      writeDraft(dk, withoutSent(readDraft(dk), text));
    }
    setImages((now) => now.filter((img) => !images.includes(img)));
    setPendingAttach((now) => (now === pendingAttach ? null : now));
    if (selectionOn) { setOffered((now) => (now === offered ? null : now)); setSelectionOn(false); }
    if (context) convMeta.current = { machine, runtime: options?.effective.runtime ?? "" };
    await conv.send(turn);
  };

  const newConversation = () => {
    conv.reset();
    setNoContext(false);
    setCurrentPage(null);
    setPendingAttach(null);
    setContextOpen(false);
    setHistory(null);
    convMeta.current = { machine, runtime: options?.effective.runtime ?? "" };
    inputRef.current?.focus();
  };

  const stop = async () => {
    setStopError("");
    const failed = await conv.stop();
    if (failed) setStopError(t("errGeneric", { msg: failed }));
  };

  // ---- the model menu
  const pick = async (item: MenuItem) => {
    setChoiceError("");
    setMenu(false);
    try {
      const r = await fetch("/_space/assistant/choice", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ machine: item.machine, model: item.model }) });
      const raw: unknown = await r.json().catch(() => null);
      const next = parseOptions(raw);
      const said = isFields(raw) && typeof raw.error === "string" ? raw.error : "";
      if (!r.ok || !next) throw new Error(said || `HTTP ${r.status}`);
      const to = { machine: next.effective.machine, runtime: next.effective.runtime };
      if (cs.started && startsOver(convMeta.current, to)) newConversation();
      convMeta.current = to;
      setOptions(next);
    } catch (e) {
      setChoiceError(t("choiceFailed", { msg: (e as Error).message }));
    }
  };

  // ---- conversations
  const [history, setHistory] = useState<Session[] | null>(null);
  const [historyError, setHistoryError] = useState("");
  const toggleHistory = async () => {
    if (history) { setHistory(null); return; }
    setHistoryError("");
    try {
      const r = await fetch(routeAt(conv.base, "/sessions"));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const raw: unknown = await r.json();
      setHistory(parseSessions(raw));
    } catch (e) {
      setHistory([]);
      setHistoryError(t("loadFailed", { msg: (e as Error).message }));
    }
  };
  const openSession = async (s: Session) => {
    setHistoryError("");
    // The list stays until the conversation is there: it says why when it could not be loaded.
    try { await conv.restore(s.sid); } catch (e) { setHistoryError(t("loadFailed", { msg: (e as Error).message })); return; }
    setHistory(null);
    setCurrentPage(null);
    setPendingAttach(null);
    setNoContext(false);
  };

  // ---- keyboard, focus, scroll
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [stick, setStick] = useState(true);
  useEffect(() => { if (stick) bodyRef.current?.scrollTo(0, 1e9); }, [cs.msgs, stick]);
  useEffect(() => { if (open) requestAnimationFrame(() => inputRef.current?.focus()); }, [open]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "Escape" || imeKey(e)) return;
    if (menu) { e.stopPropagation(); setMenu(false); return; }
    if (history) { e.stopPropagation(); setHistory(null); return; }
    if (mode === "drawer") { e.stopPropagation(); props.onClose(); }
  };

  const dock = props.dock();
  const [, dockTick] = useState(0);
  useEffect(() => dock?.subscribe(() => dockTick((n) => n + 1)), [dock]);
  const secondary = dock?.secondaryActions() ?? [];

  const named = (kind: "image" | "file") => (path: string) => routeAt(conv.base, `/sessions/${encodeURIComponent(cs.sid!)}/${kind}?path=${encodeURIComponent(path)}`);
  const md = cs.sid ? { localImage: named("image"), localFile: named("file") } : {};
  const actions = state.setup().actions ?? [];
  const replyText = (m: AiMsg) => splitChoices(m.steps.filter((s) => s.kind === "text").map((s) => s.text).join("\n\n")).text;
  const noteText = (n: string) => (n.startsWith("chat.") ? pt(n) : n);
  const placeholder = voice === "connecting" ? t("micConnecting") : voice === "recording" ? t("micListening") : voice === "transcribing" ? t("micTranscribing") : cs.busy ? t("placeholderBusy") : t("placeholder", { name: shown.title });
  useGrow(inputRef, input || placeholder);
  const carriedText = (parts: string[]) => parts.map((p) => t(p === "items" ? "carried.items" : p === "selection" ? "carried.selection" : "carried.context", { n: 1 })).join(" · ");

  const chipLabel = chip ? chip.model ? [chip.machine, chip.model].join(" · ") : [chip.machine, chip.runtime, chip.tier ? t(`tier.${chip.tier}` as Key) : t("default")].filter(Boolean).join(" · ") : "…";

  return (
    <LangContext.Provider value={lang}>
      <div ref={rootRef} className={`panel ${mode}${open ? " open" : ""}`} role={mode === "drawer" ? "dialog" : "region"} aria-modal={mode === "drawer" ? "false" : undefined} aria-label={shown.title} onKeyDown={onKeyDown}>
        <header className="head">
          <span className="ava" aria-hidden="true">{isImg(config.agent.avatar) ? <img src={config.agent.avatar} alt="" /> : config.agent.avatar || "✨"}</span>
          <span className="title"><b>{shown.title}</b>{appTitle && appTitle !== config.app.name && <small>{appTitle}</small>}</span>
          <button type="button" className="icon-btn" aria-label={t("newConversation")} title={t("newConversation")} onClick={newConversation}>{ICON.compose}</button>
          <button type="button" className="icon-btn" aria-label={t("conversations")} title={t("conversations")} aria-pressed={!!history} onClick={() => void toggleHistory()}>{ICON.history}</button>
          {secondary.map((a) => {
            let label = a.id;
            try { label = a.label(); } catch { /* the widget's own */ }
            return <button key={a.id} type="button" className="icon-btn" data-action={a.id} aria-label={label} title={label} onClick={() => dock?.open(a.id)} dangerouslySetInnerHTML={{ __html: a.icon }} />;
          })}
          {mode === "drawer" && <button type="button" className="icon-btn" data-role="close" aria-label={t("close")} title={t("close")} onClick={props.onClose}>{ICON.close}</button>}
        </header>

        <div className={`ctx${remote ? " remote" : ""}`}>
          {!cs.started ? (
            <div className="ctx-line">
              {ICON.page}
              <span className="ctx-text">{noContext ? t("pageNotShared") : t("pageWillShare")}</span>
              <button type="button" className="link" data-role="no-context" onClick={() => setNoContext(!noContext)}>{noContext ? t("keepContext") : t("dropContext")}</button>
            </div>
          ) : (
            <div className="ctx-line">
              {ICON.page}
              <span className="ctx-text">{cs.anchor ? <><b>{t("thisConversation")}:</b> {cs.anchor.summary}</> : t("noPageContext")}</span>
              {cs.anchor && (cs.anchor.items?.length || cs.anchor.view) ? <button type="button" className="link" aria-expanded={contextOpen} onClick={() => setContextOpen(!contextOpen)}>{t("details")}</button> : null}
            </div>
          )}
          {contextOpen && cs.anchor && (
            <ul className="ctx-details">
              {(cs.anchor.items ?? []).map((i, n) => <li key={n}><code>{i.kind}</code> {i.title || String(i.id)} <small>#{String(i.id)}</small></li>)}
              {cs.anchor.view && <li><code>view</code> {Object.entries(cs.anchor.view).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join(" · ")}</li>}
              {cs.anchor.more ? <li><small>+{cs.anchor.more}</small></li> : null}
            </ul>
          )}
          {moved && currentPage && (
            <div className="ctx-line now" data-role="current-page">
              <span className="ctx-text"><b>{t("currentPage")}:</b> {currentPage.summary}</span>
              {!remote && <button type="button" className="link" data-role="attach-page" onClick={() => { setPendingAttach(attachOf(currentPage)); inputRef.current?.focus(); }}>{t("attachIt")}</button>}
              <button type="button" className="link" data-role="new-from-page" onClick={newConversation}>{t("newFromPage")}</button>
            </div>
          )}
          {remote && <p className="ctx-warn" role="note">{t("remoteWarn", { app: appTitle, machine: machineName })}</p>}
        </div>

        {history && (
          <div className="history" role="list" aria-label={t("conversations")}>
            {historyError && <p className="err" role="alert">{historyError}</p>}
            {!historyError && !history.length && <p className="empty">{t("noConversations")}</p>}
            {history.map((s) => (
              <button key={s.sid} role="listitem" type="button" className={`hist-item${s.sid === cs.sid ? " on" : ""}`} onClick={() => void openSession(s)}>
                <span>{s.title || t("untitled")}</span><small>{s.ts ? relTime(s.ts, lang) : ""}</small>
              </button>
            ))}
          </div>
        )}

        <div className="body" ref={bodyRef} onScroll={() => { const el = bodyRef.current; if (el) setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 60); }}>
          {!cs.msgs.length && (
            <div className="hello">
              <span className="ava big" aria-hidden="true">{isImg(config.agent.avatar) ? <img src={config.agent.avatar} alt="" /> : config.agent.avatar || "✨"}</span>
              <b>{shown.title}</b>
              <span>{t("hello")}</span>
            </div>
          )}
          {cs.msgs.map((m: Msg, i) => m.role === "user" ? (
            <div key={i} className="msg user" dir="auto" data-msg={i}>
              {m.images?.length ? <div className="chat-images">{m.images.map((img, j) => <img key={j} src={imageURL(img)} alt={img.name} />)}</div> : null}
              {m.text}
              {m.carried.length > 0 && <small className="carried" data-role="carried">{t("carried", { what: carriedText(m.carried) })}</small>}
              {m.queued && <small className="carried">{t("queued")}</small>}
            </div>
          ) : (
            <div key={i} className="msg ai" data-msg={i}>
              <RunSteps steps={m.steps} live={m.live} md={md} historic={!!m.historic} onAnswer={(rid, decision, answers, scope) => conv.answer(rid, decision, answers, scope)} />
              {m.cards.length ? <ChatCards cards={m.cards} apiBase="/_space/assistant" cardsBase={routeAt(conv.base, "/cards")} agent={config.agent.id} actionable={!cs.msgs.slice(i + 1).some((x) => x.role === "user")} app={{ name: appTitle }} /> : null}
              {m.pending?.map((p, j) => <div key={`p${j}`} className="chat-steer pending"><b>↳ {pt("chat.steerYou")}</b> {p} <small>· {pt("chat.steerPending")}</small></div>)}
              {m.note && <div className="msg-note" role="status">{noteText(m.note)}</div>}
              {m.live && m.status && <span className="msg-status">{pt(m.status.key, m.status.vars)}</span>}
              {!m.live && (m.failed || (actions.length > 0 && replyText(m).trim())) && (
                <div className="reply-actions">
                  {m.failed && m.retry && <button type="button" className="btn2 sm" data-role="retry" disabled={cs.busy} onClick={() => void conv.retry(i)}>{t("retry")}</button>}
                  {!m.failed && actions.map((a, j) => <button key={j} type="button" className="btn2 sm" onClick={() => { try { a.run({ text: replyText(m), sessionId: cs.sid }); } catch { /* the app's own */ } }}>{a.label}</button>)}
                </div>
              )}
            </div>
          ))}
        </div>

        <div className="composer" onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }} onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); void addImages(Array.from(e.dataTransfer.files)); } }}>
          {!cs.msgs.length && shown.presets.length > 0 && (
            <div className="presets">
              {shown.presets.map((p, i) => <button key={i} type="button" className="preset" onClick={() => { if (p.send) void submit(p.prompt); else { setInput(p.prompt); inputRef.current?.focus(); } }}>{p.label}</button>)}
            </div>
          )}
          {(pendingAttach || offered) && (
            <div className="attach-row">
              {pendingAttach && <span className="tag on" data-role="pending-attach">{t("attached", { what: currentPage?.summary ?? "" })}<button type="button" aria-label={t("removeAttach")} onClick={() => setPendingAttach(null)}>{ICON.x}</button></span>}
              {offered && (
                <button type="button" className={`tag${selectionOn ? " on" : ""}`} data-role="selection" aria-pressed={selectionOn} title={offered} onClick={() => setSelectionOn(!selectionOn)}>
                  {t("selection", { text: offered.length > 40 ? `${offered.slice(0, 39)}…` : offered })}
                </button>
              )}
            </div>
          )}
          {images.length > 0 && (
            <div className="thumbs">
              {images.map((img, i) => <span key={i} className="thumb"><img src={imageURL(img)} alt={img.name} /><button type="button" aria-label={t("removeImage", { name: img.name })} onClick={() => setImages(images.filter((_, j) => j !== i))}>{ICON.x}</button></span>)}
            </div>
          )}
          {(contextError || imageError || voiceError || choiceError || stopError) && <p className="err" role="alert">{contextError || imageError || voiceError || choiceError || stopError}</p>}
          {voiceNote && !voiceError && <p className="note" role="status">{t(`note.${voiceNote.kind}`, voiceNote)}</p>}
          <div className="box">
            <textarea
              dir="auto"
              ref={inputRef}
              rows={1}
              value={input}
              readOnly={voiceBusy}
              placeholder={placeholder}
              aria-label={t("placeholder", { name: shown.title })}
              onChange={(e) => setInput(e.target.value)}
              onPaste={(e) => {
                const files = Array.from(e.clipboardData.items).filter((it) => it.type.startsWith("image/")).flatMap((it) => { const f = it.getAsFile(); return f ? [f] : []; });
                if (files.length) { e.preventDefault(); void addImages(files); }
              }}
              onKeyDown={(e) => {
                if (submitsChat(e)) { e.preventDefault(); void submit(); }
              }}
            />
            <div className="controls">
              <input ref={fileRef} type="file" hidden multiple accept="image/png,image/jpeg,image/gif,image/webp" onChange={(e) => { void addImages(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
              <button type="button" className="icon-btn" data-role="image" aria-label={imagesOff ? t("imagesOff", { model: imagesModel }) : t("addImages")} title={imagesOff ? t("imagesOff", { model: imagesModel }) : t("addImages")} disabled={imagesOff || images.length >= 4} onClick={() => fileRef.current?.click()}>{ICON.plus}</button>
              {micMode && <button type="button" className={`icon-btn mic ${voice}`} data-role="mic" aria-pressed={voiceBusy} aria-label={voiceBusy ? t("micStop") : t("mic")} title={voiceBusy ? t("micStop") : t("mic")} disabled={voice === "transcribing"} onClick={toggleMic}>{voice === "recording" || voice === "connecting" ? ICON.stopMic : ICON.mic}</button>}
              <span className="chip-wrap">
                <button type="button" className="chip" data-role="model" aria-haspopup="menu" aria-expanded={menu} title={t("model")} disabled={!chip} onClick={() => setMenu(!menu)}>
                  <span>{chipLabel}</span>{ICON.chevron}
                </button>
                {menu && chip && (
                  <div className="menu" role="menu" aria-label={t("model")}>
                    {chip.groups.map((g) => (
                      <div key={g.machine} className={`group${g.online ? "" : " offline"}`} role="group" aria-label={g.name}>
                        <div className="group-head"><b>{g.name}</b>{g.local ? <small>{t("machineThis")}</small> : null}{!g.online && <small className="why">{t("offline")}{g.reason ? ` · ${g.reason}` : ""}</small>}</div>
                        {!g.local && <p className="group-note">{t("remoteNote", { machine: g.name })}</p>}
                        {g.items.map((it) => (
                          <button key={`${it.machine}:${it.model}`} type="button" role="menuitemradio" aria-checked={it.selected} disabled={it.disabled || !g.online} className={`item${it.selected ? " on" : ""}`} onClick={() => void pick(it)}>
                            <span className="tick">{it.selected ? ICON.check : null}</span>
                            <span className="what">{it.isDefault ? t("defaultOf", { what: [it.label.runtime, it.label.tier ? t(`tier.${it.label.tier}` as Key) : ""].filter(Boolean).join(" · ") }) : it.label.vendor !== undefined ? [t("gateway"), it.label.vendor].filter(Boolean).join(" · ") : [it.label.runtime, it.label.tier ? t(`tier.${it.label.tier}` as Key) : ""].filter(Boolean).join(" · ")}{it.label.model ? <small> {it.label.model}</small> : null}</span>
                            {it.images === false && <small className="mark">{t("noImages")}</small>}
                            {it.note && <small className="mark">{t("unavailable")}</small>}
                          </button>
                        ))}
                      </div>
                    ))}
                    <p className="menu-note">{t("switchNote")}</p>
                  </div>
                )}
              </span>
              <span className="grow" />
              {cs.busy && <button type="button" className="icon-btn stop" data-role="stop" aria-label={cs.stopping ? t("stopping") : t("stop")} title={t("stop")} disabled={cs.stopping} onClick={() => void stop()}>{ICON.stop}</button>}
              <button type="button" className="send" data-role="send" aria-label={t("send")} title={t("send")} disabled={sending || voiceBusy || (!input.trim() && !images.length)} onClick={() => void submit()}>{ICON.send}</button>
            </div>
          </div>
        </div>
      </div>
    </LangContext.Provider>
  );
}
