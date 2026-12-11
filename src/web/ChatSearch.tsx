import { useEffect, useState } from "react";
import { type AgentInfo, type SessionHit, getJson } from "./api.ts";
import { relTime } from "./format.ts";
import { markWords, searchWords } from "./chat-search.ts";
import { SearchField } from "./Controls.tsx";
import { localized, useLang } from "./i18n.ts";
import { EmptyState, Notice } from "./States.tsx";

/** How long the box waits after the last key before it asks the Space. */
const DEBOUNCE_MS = 250;

/**
 * The chat's search over every agent's sessions on this Space (docs/sessions.md#search): a box, and
 * while it has words, the messages that hold them, each naming its agent and session. Picking one
 * opens that session at that message (`onOpen`). `onActive` tells whether the results show, so the
 * chat can give them the room of its session list. A hit of the `current` agent does not repeat its name.
 */
export function ChatSearch({ agents, current, onOpen, onActive, className }: { agents: AgentInfo[]; current?: string; onOpen: (hit: SessionHit) => void; onActive?: (active: boolean) => void; className?: string }) {
  const { lang, t } = useLang();
  const [q, setQ] = useState("");
  const [found, setFound] = useState<{ q: string; hits: SessionHit[] } | null>(null);
  const [failed, setFailed] = useState("");
  const words = q.trim();
  useEffect(() => {
    onActive?.(Boolean(words));
    if (!words) {
      setFound(null);
      setFailed("");
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      getJson<{ hits: SessionHit[] }>(`/api/sessions/search?q=${encodeURIComponent(words)}&limit=30`)
        .then((j) => { if (live) { setFound({ q: words, hits: j.hits }); setFailed(""); } })
        .catch((e: Error) => { if (live) { setFound({ q: words, hits: [] }); setFailed(/not available/.test(e.message) ? t("chat.searchUnavailable") : t("chat.searchFailed", { error: e.message })); } });
    }, DEBOUNCE_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [words]);
  const marked = searchWords(found?.q ?? words);
  const agentTitle = (id: string) => {
    const a = agents.find((x) => x.id === id && !x.peer);
    return a ? localized(lang, a).title : id;
  };
  return (
    <div className={`chat-search${className ? ` ${className}` : ""}`}>
      <SearchField value={q} onChange={setQ} label={t("chat.searchLabel")} className="chat-search-box" />
      {words && (
        <div className="chat-search-hits" aria-live="polite" aria-busy={found?.q !== words}>
          {failed ? <Notice tone="danger" className="hist-empty">{failed}</Notice>
            : found === null ? <p className="chat-search-note">{t("chat.searching")}</p>
            : found.hits.length === 0 ? <EmptyState small className="hist-empty" title={t("chat.searchNone")} />
            : found.hits.map((h) => (
              <button key={`${h.agent} ${h.sid} ${h.seq}`} type="button" className="chat-search-hit" onClick={() => onOpen(h)}>
                <span className="chat-search-where">
                  <span className="chat-search-title">{h.agent === current ? "" : <span className="chat-search-agent">{agentTitle(h.agent)} · </span>}{h.title || t("chat.untitled")}</span>
                  <span className="hist-time">{relTime(h.ts, lang)}</span>
                </span>
                <span className="chat-search-snippet">
                  {h.role === "user" && <span className="chat-search-who">{t("chat.searchYou")}: </span>}
                  {markWords(h.snippet, marked).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
                </span>
              </button>
            ))}
        </div>
      )}
    </div>
  );
}
