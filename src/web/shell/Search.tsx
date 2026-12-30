/**
 * Search (docs/unified-shell.md): one box over apps, agents, dashboards, conversations and what was
 * said in them, tools and settings. Enter opens the first. The right pane's "+" uses the same box for
 * what can stand beside a conversation.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ConversationView } from "../../space/conversations/types.ts";
import { type SessionHit, getJson } from "../api.ts";
import { markWords, searchWords } from "../chat-search.ts";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { Window } from "../Window.tsx";
import { imeKey } from "../ime-keys.ts";
import { useShell } from "./context.ts";
import { type Entry, EntryIcon, talkEntry } from "./entries.tsx";
import { StateMark } from "./Rail.tsx";
import { type SearchRow, hitRows, searchRows } from "./search-rules.ts";
import { readArchived } from "./shell-data.ts";
import { markOf, railConversations } from "./shell-rules.ts";

const WAIT_MS = 200;
/** Conversations shown before anything is typed. */
const RECENT = 8;

export default function Search({ entries, pins, badges = {}, beside, onPick, onClose }: {
  /** Apps, agents, dashboards, tools and settings sections; the conversations are the shell's. */
  entries: Entry[];
  /** Shown before anything is typed, after the recent conversations: what is pinned, and what the rail's foot leaves out. */
  pins: Entry[];
  /** Counts beside an entry, by ref. */
  badges?: Record<string, number>;
  /** Choosing what to open beside the page: apps and conversations only. */
  beside?: boolean;
  /** `seq`: the message the words were found in. */
  onPick: (e: Entry, seq?: number) => void;
  onClose: () => void;
}) {
  const { t } = useLang();
  const { conversations: listed } = useShell();
  // The shell's list leaves the archived ones out; this is the way back to one.
  const [archived, setArchived] = useState<ConversationView[]>([]);
  useEffect(() => {
    void readArchived().then(setArchived, () => {});
  }, []);
  const conversations = useMemo(() => [...listed, ...archived.filter((c) => !listed.some((x) => x.id === c.id))], [listed, archived]);
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const [found, setFound] = useState<SessionHit[]>([]);
  const box = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const words = q.trim();
  useEffect(() => {
    if (words.length < 2) return setFound([]);
    let live = true;
    const timer = setTimeout(() => {
      getJson<{ hits: SessionHit[] }>(`/api/sessions/search?q=${encodeURIComponent(words.slice(0, 200))}&limit=30`).then(
        (d) => live && setFound(d.hits),
        () => live && setFound([]),
      );
    }, WAIT_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [words]);

  const rows = useMemo(() => {
    const untitled = t("shell.untitled");
    const talks = [...conversations].sort((a, b) => Number(a.archived) - Number(b.archived) || b.lastActiveAt - a.lastActiveAt);
    const fits = (e: Entry) => !beside || e.kind === "app" || e.kind === "talk";
    const recent = railConversations(conversations).sort((a, b) => Number(markOf(b, conversations) === "needs-you") - Number(markOf(a, conversations) === "needs-you"));
    const idle = beside ? entries.filter((e) => e.kind === "app") : [...recent.slice(0, RECENT).map((c) => talkEntry(c, untitled)), ...pins];
    return searchRows(q, [...entries, ...talks.map((c) => talkEntry(c, untitled))].filter(fits), idle, hitRows(found, conversations, (c) => talkEntry(c, untitled)));
  }, [q, entries, pins, conversations, found, beside]);
  const front = Math.min(at, Math.max(0, rows.length - 1));
  useEffect(() => {
    list.current?.children[front]?.scrollIntoView({ block: "nearest" });
  }, [front]);
  const pick = (r: SearchRow | undefined) => {
    if (!r) return;
    onClose();
    onPick(r.entry, r.seq);
  };
  const label = t(beside ? "shell.search.beside" : "shell.search.placeholder");
  return (
    <Window open onClose={onClose} size="s" head="none" className="sh-search" title={t("shell.search")} initialFocus={box}>
      <div className="sh-search-box">
        <Glyph name="search" size={16} weight={1.4} />
        <input
          ref={box}
          value={q}
          role="combobox"
          aria-expanded={rows.length > 0}
          aria-controls="sh-search-list"
          aria-activedescendant={rows.length ? `sh-found-${front}` : undefined}
          aria-label={label}
          placeholder={label}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => {
            setQ(e.target.value);
            setAt(0);
          }}
          onKeyDown={(e) => {
            if (imeKey(e)) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (rows.length) setAt((front + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(rows[front]);
            }
          }}
        />
      </div>
      <ul ref={list} id="sh-search-list" className="sh-found" role="listbox" aria-label={t("shell.search")}>
        {rows.map((r, i) => (
          <li key={r.entry.ref} id={`sh-found-${i}`} role="option" aria-selected={i === front} onPointerMove={() => i !== front && setAt(i)} onClick={() => pick(r)}>
            <FoundEntry entry={r.entry} badge={badges[r.entry.ref] ?? 0} snippet={r.snippet} words={words} />
          </li>
        ))}
      </ul>
      {words && !rows.length ? <p className="sh-found-none">{t("shell.search.none")}</p> : null}
    </Window>
  );
}

function FoundEntry({ entry: e, badge, snippet, words }: { entry: Entry; badge: number; snippet: string | undefined; words: string }) {
  const { t } = useLang();
  const { conversations } = useShell();
  const talk = e.kind === "talk" ? conversations.find((c) => c.id === e.id && !c.archived) : undefined;
  return (
    <>
      <EntryIcon entry={e} />
      <span className="sh-label">
        {e.title}
        {snippet && (
          <small>
            {markWords(snippet, searchWords(words)).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : p.text))}
          </small>
        )}
      </span>
      {e.peer && <span className="sh-machine">{e.peer}</span>}
      {badge > 0 && <b className="sh-count">{badge}</b>}
      {talk ? <StateMark mark={markOf(talk, conversations)} /> : <span className="sh-machine">{t(e.kind === "talk" ? "shell.archived" : `shell.kind.${e.kind}`)}</span>}
    </>
  );
}
