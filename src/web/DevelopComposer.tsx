import { useEffect, useRef, useState } from "react";
import type { ModelChoice } from "./api.ts";
import { type ChatImage, imageURL, readChatImages } from "./chat-images.ts";
import { Glyph } from "./ChatToolRow.tsx";
import { PERMISSIONS, type Permission, type SessionView, type Turn } from "./develop-api.ts";
import { PERMISSION_KEYS, isRunning } from "./develop-rules.ts";
import { type Key, useLang } from "./i18n.ts";
import { PillMenu } from "./OrdersBits.tsx";
import { ModelMenu } from "./OrdersComposer.tsx";
import { EFFORTS, sendWhen } from "./orders-rules.ts";

/**
 * The Develop page's message box (docs/develop.md#the-page): words, pasted or attached pictures, and
 * the session's model, effort and permission, each kept on the session. While a turn runs, Enter adds
 * the message to it (the agent reads it between steps) and Alt+Enter queues it for when the turn
 * ends; Shift+Enter is a new line. Stop ends the running turn. A later part adds `/` commands and
 * `@` files here.
 */

const EFFORT_KEY: Record<string, Key> = { low: "orders.effort.low", medium: "orders.effort.medium", high: "orders.effort.high", xhigh: "orders.effort.xhigh", max: "orders.effort.max" };

/** A draft per session, kept while the page stays loaded. */
const drafts = new Map<number, string>();

export default function DevelopComposer({ session, models, defaultModel, onSend, onQueue, onStop, stopping, onSettings }: {
  session: SessionView;
  models: ModelChoice[];
  /** What Default stands for: the Developer's own model. */
  defaultModel: string;
  /** Send now: a new turn, or words added to the running one. Resolves to an error, or null. */
  onSend: (turn: Turn) => Promise<string | null>;
  /** Keep for when the running turn ends. */
  onQueue: (turn: Turn) => void;
  onStop: () => void;
  stopping: boolean;
  onSettings: (patch: { model?: string | null; permission?: Permission; effort?: string | null }) => void;
}) {
  const { t } = useLang();
  const [text, setText] = useState(drafts.get(session.id) ?? "");
  const [images, setImages] = useState<ChatImage[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const pick = useRef<HTMLInputElement>(null);
  const running = isRunning(session);
  useEffect(() => {
    setText(drafts.get(session.id) ?? "");
    setImages([]);
    setErr("");
  }, [session.id]);
  useEffect(() => {
    drafts.set(session.id, text);
  }, [text, session.id]);

  const take = async (files: File[]) => {
    try {
      setImages(await readChatImages(files, images));
    } catch {
      setErr(t("chat.imageError"));
    }
  };
  const submit = async (alt: boolean) => {
    const message = text.trim();
    if ((!message && !images.length) || busy || session.missing) return;
    const turn = { message, images };
    setErr("");
    if (sendWhen(running, true, alt) === "queue") {
      onQueue(turn);
    } else {
      setBusy(true);
      const failed = await onSend(turn);
      setBusy(false);
      if (failed) return setErr(failed);
    }
    setText("");
    setImages([]);
    drafts.delete(session.id);
    input.current?.focus();
  };

  const effortItems = [{ key: "", label: t("orders.model.default"), selected: !session.effort }, ...EFFORTS.map((e) => ({ key: e, label: t(EFFORT_KEY[e]!), selected: session.effort === e }))];
  const permItems = PERMISSIONS.map((p) => ({ key: p, label: t(PERMISSION_KEYS[p].label), hint: t(PERMISSION_KEYS[p].hint), selected: session.permission === p }));
  return (
    <div className="develop-compose">
      <div
        className={`composer orders-composer develop-composer${drag ? " drag" : ""}${running ? " running" : ""}`}
        onDragOver={(e) => {
          if ([...e.dataTransfer.items].some((i) => i.kind === "file")) {
            e.preventDefault();
            setDrag(true);
          }
        }}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          void take([...e.dataTransfer.files]);
        }}
      >
        {images.length > 0 && (
          <div className="orders-chips">
            {images.map((im, i) => (
              <span key={i} className="orders-chip-img">
                <img src={imageURL(im)} alt="" />
                <button type="button" className="orders-chip-x" title={t("orders.removeImage")} aria-label={t("orders.removeImage")} onClick={() => setImages(images.filter((_, j) => j !== i))}>
                  <Glyph name="close" size={10} weight={1.6} />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={input}
          rows={1}
          value={text}
          disabled={session.missing}
          placeholder={t(running ? "develop.sayRunning" : "develop.say")}
          aria-label={t("develop.say")}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
            if (files.length) {
              e.preventDefault();
              void take(files);
            }
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            void submit(e.altKey);
          }}
        />
        <input ref={pick} type="file" accept="image/*" multiple hidden onChange={(e) => (void take([...(e.target.files ?? [])]), (e.target.value = ""))} />
        <div className="orders-composer-bar">
          <div className="orders-composer-tools">
            <button type="button" className="chat-attach" title={t("orders.attach")} aria-label={t("orders.attach")} onClick={() => pick.current?.click()}>
              <Glyph name="attach" size={16} />
            </button>
            <ModelMenu value={session.model} options={models} defaultName={defaultModel} notes={[]} onChange={(model) => onSettings({ model })} />
            <PillMenu name={t("develop.effort")} icon={<Glyph name="gear" size={13} />} value={session.effort ? t(EFFORT_KEY[session.effort] ?? "orders.model.default") : t("develop.effort")} items={effortItems} onPick={(k) => onSettings({ effort: k || null })} className="orders-pill-effort" />
            <PillMenu name={t("develop.permission")} icon={<Glyph name="shield" size={13} />} value={t(PERMISSION_KEYS[session.permission].label)} items={permItems} onPick={(k) => onSettings({ permission: k as Permission })} className={`orders-pill-perm${session.permission === "full" ? " lit" : ""}`} />
          </div>
          <div className="orders-composer-send">
            {running && (
              <button type="button" className="chat-send orders-stop" title={t("develop.stop")} aria-label={t("develop.stop")} disabled={stopping} onClick={onStop}>
                <Glyph name="stop" size={14} weight={1.6} />
              </button>
            )}
            <button type="button" className="chat-send" title={t(running ? "develop.add" : "develop.send")} aria-label={t(running ? "develop.add" : "develop.send")} disabled={(!text.trim() && !images.length) || busy || session.missing} onClick={() => void submit(false)}>
              <Glyph name="send" size={16} weight={1.6} />
            </button>
          </div>
        </div>
      </div>
      {err && <p className="develop-err" role="alert">{err}</p>}
      <p className="develop-hint">{t(running ? "develop.hintRunning" : "develop.hint")}</p>
    </div>
  );
}
