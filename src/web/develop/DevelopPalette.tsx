import { useEffect, useRef, useState } from "react";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { StatusGlyph } from "../OrdersBits.tsx";
import { imeKey } from "../ime-keys.ts";
import { type ProjectView, type SearchHit, type SessionView, searchSessions } from "./develop-api.ts";
import { type PaletteRow, STATE_GLYPH, STATE_KEYS, paletteRows, whereOf } from "./develop-rules.ts";

/**
 * The jump palette (⌘/Ctrl K; docs/develop.md#taken-from-orca, Orca's quick open): one box over the
 * page that finds a session by its title, project or branch (waiting ones first), then what was said
 * in the conversations (the sidebar search's route), and offers New session in a project it names,
 * or in the project kept from last time when nothing matched. ↑ ↓ move, Enter opens, Escape closes.
 */

type Row = PaletteRow | { kind: "hit"; hit: SearchHit };

export default function DevelopPalette({ sessions, projects, start, onOpen, onNew, onClose }: {
  sessions: SessionView[];
  projects: ProjectView[];
  start: ProjectView | null;
  onOpen: (id: number, seq: number | null) => void;
  onNew: (p: ProjectView) => void;
  onClose: () => void;
}) {
  const { t } = useLang();
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const box = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const asked = useRef(0);
  useEffect(() => {
    box.current?.focus();
  }, []);
  // What was said: the same route as the sidebar's search, after a pause, for two characters or more.
  useEffect(() => {
    const words = q.trim();
    const n = ++asked.current;
    if (words.length < 2) {
      setHits([]);
      return;
    }
    const timer = setTimeout(() => {
      searchSessions(words).then((d) => n === asked.current && setHits(d.hits.filter((h) => h.seq !== null)), () => n === asked.current && setHits([]));
    }, 200);
    return () => clearTimeout(timer);
  }, [q]);
  const base = paletteRows(q, sessions, projects, start);
  const rows: Row[] = [...base.filter((r) => r.kind === "session"), ...hits.slice(0, 8).map((hit) => ({ kind: "hit" as const, hit })), ...base.filter((r) => r.kind === "new")];
  const at = Math.min(active, Math.max(0, rows.length - 1));
  useEffect(() => {
    setActive(0);
  }, [q]);
  useEffect(() => {
    list.current?.querySelector(`#develop-pal-${at}`)?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const pick = (r: Row | undefined) => {
    if (!r) return;
    onClose();
    if (r.kind === "session") onOpen(r.session.id, null);
    else if (r.kind === "hit") onOpen(r.hit.session, r.hit.seq);
    else onNew(r.project);
  };
  const byId = new Map(sessions.map((s) => [s.id, s]));
  return (
    <div className="orders-sheet-scrim develop-pal-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="develop-pal" role="dialog" aria-label={t("develop.pal.title")}>
        <div className="develop-pal-box">
          <Glyph name="search" size={14} />
          <input
            ref={box}
            value={q}
            role="combobox"
            aria-expanded={rows.length > 0}
            aria-controls="develop-pal-list"
            aria-activedescendant={rows.length ? `develop-pal-${at}` : undefined}
            aria-label={t("develop.pal.title")}
            placeholder={t("develop.pal.placeholder")}
            spellCheck={false}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (imeKey(e)) return;
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                if (rows.length) setActive((at + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
              } else if (e.key === "Enter") {
                e.preventDefault();
                pick(rows[at]);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }
            }}
          />
          <kbd>Esc</kbd>
        </div>
        <ul id="develop-pal-list" className="develop-pal-list" role="listbox" aria-label={t("develop.pal.title")} ref={list}>
          {rows.length === 0 && <li className="develop-quiet develop-pal-none">{t("develop.pal.none")}</li>}
          {rows.map((r, i) => {
            const props = { id: `develop-pal-${i}`, role: "option", "aria-selected": i === at, className: `develop-pal-row${i === at ? " on" : ""}`, onMouseEnter: () => setActive(i), onClick: () => pick(r) } as const;
            if (r.kind === "session") {
              const s = r.session;
              const where = whereOf(s);
              return (
                <li key={`s${s.id}`} {...props}>
                  <StatusGlyph kind={STATE_GLYPH[s.state]} label={t(STATE_KEYS[s.state])} still />
                  <span className="develop-pal-title">{s.title || t("develop.untitled")}</span>
                  <span className="develop-pal-meta">{s.projectName} · {where.kind === "branch" ? where.branch : t("develop.checkout")}</span>
                </li>
              );
            }
            if (r.kind === "hit") {
              const s = byId.get(r.hit.session);
              return (
                <li key={`h${r.hit.session}:${r.hit.seq}`} {...props}>
                  <Glyph name="history" size={13} />
                  <span className="develop-pal-title">{r.hit.snippet ?? r.hit.title}</span>
                  <span className="develop-pal-meta">{s?.title || r.hit.title || t("develop.untitled")}</span>
                </li>
              );
            }
            return (
              <li key={`n${r.project.id}`} {...props}>
                <Glyph name="plus" size={13} />
                <span className="develop-pal-title">{t("develop.newSessionIn", { name: r.project.name })}</span>
                <span className="develop-pal-meta" title={r.project.path}>{r.project.path}</span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
