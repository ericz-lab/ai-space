/**
 * The microphone for an app in a frame (docs/app-spec.md#the-microphone). A package's frame does not have it, so its
 * page asks through the bar's messages, the person is asked in this page's words, and once they allowed that app a
 * second, unseen frame on the app's own origin is opened with the microphone: the page listens through it and stays
 * as it is. Taken away, the frame goes and what was listening ends with it. Nothing is lent to an app not allowed.
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { MicLending, PageMessage, ShellMessage } from "../../space/app-bar.ts";
import { FRAME_PATH, readFrameState } from "../../space/packages/frame-protocol.ts";
import type { AppInfo } from "../api.ts";
import { localized, useLang } from "../i18n.ts";
import { micRefused, setMicTrouble } from "../mic.ts";
import { EntryIcon, appEntry } from "./entries.tsx";
import { micGrant, onMicGrant, setMicGrant } from "./mic-grants.ts";
import { frameHref } from "./shell-rules.ts";

/** A frame that has not opened by then lends nothing: its machine does not answer, or the browser keeps no session for it. */
const OPEN_MS = 10_000;
let frames = 0;

export type AppMic = {
  lending: MicLending;
  hear: (m: Extract<PageMessage, { type: "mic" | "refused" }>, origin: string) => void;
  /** Another page is in the frame, or none: what was lent to the last one ends. */
  gone: () => void;
  /** The question, and the frame that lends. */
  view: ReactNode;
};

/** `url`: the entry of a package, which has to ask; undefined for a source app, whose frame has the microphone. */
export function useAppMic(app: AppInfo | undefined, url: string | undefined, send: (m: ShellMessage) => void, focus: () => void): AppMic {
  const { t, lang } = useLang();
  const [asking, setAsking] = useState(false);
  const [lent, setLent] = useState<{ name: string; origin: string } | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const open = useRef(false);
  /** What the page asked and still waits for, and where it is. */
  const waiting = useRef<string[]>([]);
  const at = useRef("");
  const id = app?.id;
  const title = app ? localized(lang, app).title : "";

  const answer = (name?: string) => {
    for (const ask of waiting.current.splice(0)) send({ type: "mic", id: ask, ...(name ? { frame: name } : {}) });
  };
  const take = () => {
    open.current = false;
    setLent(null);
    setAsking(false);
    answer();
  };
  const lend = () => {
    setAsking(false);
    if (lent) return void (open.current && answer(lent.name));
    setLent({ name: `space-mic-${++frames}-${Date.now().toString(36)}`, origin: at.current });
  };
  const settle = async () => {
    if (!id) return answer();
    // Read each time: it may have been changed in another window. Unread, the person is asked.
    const value = await micGrant(id).catch(() => "ask" as const);
    if (!waiting.current.length) return;
    if (value === "allow") return lend();
    if (value === "ask") return setAsking(true);
    take();
    setMicTrouble({ kind: "off", app: title });
  };
  const now = useRef({ settle, take });
  now.current = { settle, take };

  useEffect(() => onMicGrant((changed, value) => changed === id && value !== "allow" && now.current.take()), [id]);
  useEffect(() => {
    if (!lent) return;
    const hear = (e: MessageEvent<unknown>) => {
      if (!e.source || e.source !== frame.current?.contentWindow) return;
      const state = readFrameState(e.data)?.state;
      if (!state) return;
      if (state !== "ready") return fail();
      clearTimeout(timer);
      open.current = true;
      answer(lent.name);
    };
    const fail = () => {
      clearTimeout(timer);
      now.current.take();
      setMicTrouble({ kind: "failed" });
    };
    const timer = setTimeout(fail, OPEN_MS);
    addEventListener("message", hear);
    return () => {
      clearTimeout(timer);
      removeEventListener("message", hear);
    };
  }, [lent]);

  const say = (allowed: boolean) => {
    // Not saved, it holds for this once, and the person is asked again.
    if (id) void setMicGrant(id, allowed ? "allow" : "ask").catch(() => {});
    if (allowed) lend();
    else take();
    focus();
  };
  return {
    lending: url ? "ask" : "own",
    hear: (m, origin) => {
      if (m.type === "refused") return void micRefused(m.reason, true);
      if (!url || !/^https?:\/\//.test(origin)) return send({ type: "mic", id: m.id });
      at.current = origin;
      waiting.current.push(m.id);
      if (waiting.current.length === 1) void now.current.settle();
    },
    gone: () => {
      waiting.current = [];
      now.current.take();
    },
    view: (
      <>
        {asking && app && (
          <div className="sh-mic">
            <div className="sh-mic-card" role="group" aria-label={t("mic.ask", { app: title })}>
              <EntryIcon entry={appEntry(app, lang)} />
              <p role="alert">{t("mic.ask", { app: title })}</p>
              <span>
                <button type="button" className="btn2 sm ghost" onClick={() => say(false)}>{t("mic.notNow")}</button>
                <button type="button" className="btn2 sm primary" onClick={() => say(true)}>{t("mic.allow")}</button>
              </span>
            </div>
          </div>
        )}
        {/* The gateway's page that renews a session, and stays: it runs nothing of the app's, and the app's page reaches it as its own origin's. */}
        {lent && url && <iframe key={lent.name} ref={frame} name={lent.name} hidden title="" aria-hidden="true" src={frameHref(url, FRAME_PATH)} sandbox="allow-scripts allow-same-origin" allow={`microphone ${lent.origin}`} />}
      </>
    ),
  };
}
