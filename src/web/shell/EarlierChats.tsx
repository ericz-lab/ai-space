import { useEffect, useState } from "react";
import type { KeptChat, KeptMessage } from "../../space/chat/types.ts";
import { getJson } from "../api.ts";
import Markdown from "../develop/transcript/Markdown.tsx";
import { dateTime, relTime } from "../format.ts";
import { useLang } from "../i18n.ts";
import { LongWords } from "../LongWords.tsx";
import { Loading, Notice } from "../States.tsx";
import { Window } from "../Window.tsx";

/**
 * What the person asked in an app's own chat, from before its conversations were ai-space's
 * (docs/chat.md#reading-them-back): one quiet button under a new conversation's box, absent
 * when there is nothing, and a window with the list and one chat of it, to read.
 */
export default function EarlierChats({ app }: { app: string }) {
  const { t, lang } = useLang();
  const [chats, setChats] = useState<KeptChat[]>([]);
  const [open, setOpen] = useState(false);
  const [chat, setChat] = useState<KeptChat | null>(null);
  useEffect(() => {
    let gone = false;
    setChats([]);
    // A Space from before this has no such route: then there is no button.
    getJson<{ chats: KeptChat[] }>(`/api/panel/chats?app=${encodeURIComponent(app)}`).then((d) => !gone && setChats(d.chats), () => {});
    return () => void (gone = true);
  }, [app]);
  if (!chats.length) return null;
  const back = () => setChat(null);
  return (
    <>
      <nav className="tk-begin"><button type="button" onClick={() => setOpen(true)}>{t("talk.earlier", { n: chats.length })}</button></nav>
      <Window
        open={open}
        onClose={() => (setOpen(false), back())}
        size="s"
        title={chat ? chat.title : t("talk.earlierTitle")}
        {...(chat ? { subtitle: dateTime(chat.at, lang), onBack: back } : {})}
        onEscape={() => !!chat && (back(), true)}
      >
        {chat ? <Kept app={app} id={chat.id} /> : (
          <div className="tk-kept">
            {chats.map((c) => (
              <button key={c.id} type="button" className="tk-menu-row" onClick={() => setChat(c)}>
                <span className="tk-menu-label" dir="auto">{c.title}</span>
                <small>{relTime(c.at, lang)}</small>
              </button>
            ))}
          </div>
        )}
      </Window>
    </>
  );
}

function Kept({ app, id }: { app: string; id: number }) {
  const { t } = useLang();
  const [read, setRead] = useState<{ messages: KeptMessage[] } | { error: string } | null>(null);
  useEffect(() => {
    let gone = false;
    getJson<{ messages: KeptMessage[] }>(`/api/panel/chats/${id}?app=${encodeURIComponent(app)}`).then((d) => !gone && setRead(d), (e: Error) => !gone && setRead({ error: e.message }));
    return () => void (gone = true);
  }, [app, id]);
  if (!read) return <Loading />;
  if ("error" in read) return <Notice tone="danger">{t("talk.noHistory", { error: read.error })}</Notice>;
  return (
    <div className="tk tk-kept read">
      {read.messages.map((m) => (
        <div key={m.id} className={`tk-kept-${m.role}`}>
          {m.images.map((i) => <img key={i.url} src={i.url} alt={i.name} />)}
          {m.role === "user" ? <LongWords text={m.text} /> : <Markdown text={m.text} />}
          {m.error && <p className="tk-error">{m.error}</p>}
        </div>
      ))}
    </div>
  );
}
