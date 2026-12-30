import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { getJson, peerApi } from "./api.ts";
import { dateTime, fmtDuration, relTime } from "./format.ts";
import { useLang } from "./i18n.ts";
import { type Appearance, currentAppearance, luminance, onAppearance } from "./theme.ts";
import { pollWhileVisible } from "./poll.ts";
import TerminalKeyRow from "./TerminalKeyRow.tsx";
import TerminalNotice, { type TerminalSay, afterCopy } from "./TerminalNotice.tsx";
import { takeClipboardKeys, takeCopies } from "./terminal-copy.ts";
import { takeCellWidths } from "./terminal-width.ts";
import { IconButton, Window } from "./Window.tsx";
import { ConfirmButton, onTabKeys } from "./Controls.tsx";
import { EmptyState, Loading, Notice } from "./States.tsx";
import { offlineLast } from "./offline-last.ts";
import { CLOSED_REASON, type LinkState, TerminalLink, keptSessions } from "./terminal-link.ts";
import { Passphrases } from "./terminal-pass.ts";
import { type Modifiers, NO_MODIFIERS, type TerminalKey, keySequence, typedSequence } from "./terminal-keys.ts";

// Terminal window (a floating panel): shells on this machine and on peer machines, in xterm.js.
// - Mounted permanently (closing only slides it away) so sessions survive closing the panel.
// - One tab per session; each has its own xterm and socket. Keystrokes go as binary frames,
//   resizes as JSON text frames; output comes back as binary, control messages as JSON.
// - Opening a session, its socket and taking it up again after a lost connection are terminal-link.ts.
//   Passphrases live in memory only, one per machine (terminal-pass.ts). A page the system threw away
//   in the background shows the tabs it had again.
// - Nothing here decides what runs: the server picks the shell, the directory and the environment.
// - On a phone a row of the keys a soft keyboard lacks sits under the terminal (TerminalKeyRow.tsx,
//   terminal-keys.ts). Its keys go through `term.input`, so they reach the socket the way typing
//   does; its sticky Ctrl and Alt also apply to the next character typed on the keyboard.

type Machine = { name: string; peer?: string; enabled: boolean; health: "ok" | "down" };
type Recent = { id: string; startedAt: number; endedAt?: number; exitCode?: number | null; reason?: string; agent: string; bytesIn: number; bytesOut: number };
type Open = { id: string; state?: "pending" | "open" | "kept"; keptUntil?: number };
type Status = { enabled: boolean; backend?: string; shell: string; passphrase: boolean; idleMs: number; maxSessions: number; active: number; machines: Machine[]; sessions: Open[]; recent: Recent[] };

type Tab = {
  key: string;
  machine: Machine;
  n: number;
  term: XTerm;
  fit: FitAddon;
  link?: TerminalLink;
  state: LinkState;
  started: boolean;
  /** Its place among the sessions this browser tab remembers. */
  slot: string;
  /** Remembered from before this page was loaded, and not seen again yet. */
  found?: boolean;
  /** It was open on this page. */
  shown?: boolean;
  /** Waits for the machine's passphrase. */
  locked?: boolean;
  /** What the page has to say over it. */
  say?: TerminalSay;
  /** The tab was closed. */
  gone?: boolean;
};

const kept = keptSessions();
const SLOT = "window:";

const FONT = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';
// ANSI colors stay fixed per brightness so program output keeps its contrast; the ground, text,
// cursor and selection come from the panel's appearance (theme.ts). A light ground gets the darker
// ANSI set, a dark ground xterm's defaults.
const LIGHT_ANSI = { black: "#1d1d1f", brightBlack: "#6e6e73", white: "#e5e5ea", brightWhite: "#ffffff", blue: "#2563eb", brightBlue: "#3b82f6", green: "#16a34a", brightGreen: "#22c55e", red: "#dc2626", brightRed: "#ef4444", yellow: "#b45309", brightYellow: "#d97706", magenta: "#9333ea", brightMagenta: "#a855f7", cyan: "#0e7490", brightCyan: "#0891b2" };
const DARK_ANSI = { brightBlack: "#6b7280", white: "#d1d5db", brightWhite: "#f9fafb" };
const themeOf = (a: Appearance = currentAppearance()) => {
  const { terminal, terminalText, selection } = a.resolved;
  const dark = luminance(terminal) < 0.3;
  return { ...(dark ? { ...DARK_ANSI, black: terminal } : LIGHT_ANSI), background: terminal, foreground: terminalText, cursor: terminalText, cursorAccent: terminal, selectionBackground: selection };
};
const dim = (s: string) => `\r\n\x1b[2m[${s}]\x1b[0m\r\n`;
const red = (s: string) => `\r\n\x1b[31m${s}\x1b[0m\r\n`;

const baseOf = (m: Machine) => peerApi(m.peer, "/terminal");

export default function Terminal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { lang, t } = useLang();
  const tRef = useRef(t);
  tRef.current = t;
  const [status, setStatus] = useState<Status | null>(null);
  const [err, setErr] = useState("");
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [cur, setCur] = useState<string | null>(null);
  const [machine, setMachine] = useState("");
  const [pass, setPass] = useState("");
  /** The machine that refused a session for want of its passphrase, and what it said. */
  const [needPass, setNeedPass] = useState<{ machine: string; error: string } | null>(null);
  const [hist, setHist] = useState(false);
  const [mods, setMods] = useState<Modifiers>(NO_MODIFIERS);
  const modsRef = useRef(mods);
  modsRef.current = mods;
  const panelRef = useRef<HTMLDivElement>(null);
  const [passes] = useState(() => new Passphrases());
  const machineRef = useRef(machine);
  machineRef.current = machine;
  const counters = useRef<Record<string, number>>({});
  const bodyRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // Unmounted (a host closed the page it showed, src/web/host-pages.ts): its shells end with it, as a closed tab's do.
  useEffect(
    () => () => {
      for (const tab of tabsRef.current) {
        tab.gone = true;
        tab.link?.close();
        tab.term.dispose();
      }
    },
    [],
  );
  const curRef = useRef(cur);
  curRef.current = cur;

  const load = () =>
    getJson<Status>("/api/terminal")
      .then((s) => {
        setStatus(s);
        setErr("");
        setMachine((m) => (m && s.machines.some((x) => x.name === m) ? m : (s.machines.find((x) => x.enabled) ?? s.machines[0])?.name ?? ""));
      })
      // Over an open terminal the message would cover its output; the tab says itself that the connection is lost.
      .catch((e) => !tabsRef.current.length && setErr(String((e as Error).message || e)));

  useEffect(() => {
    if (!open) return;
    void load();
    return pollWhileVisible(load, 30_000);
  }, [open]);

  const bump = (tab: Tab, patch: Partial<Tab>) => {
    Object.assign(tab, patch);
    setTabs((all) => [...all]);
  };

  // The visible terminal follows its container; a hidden one is fitted when it becomes visible.
  const fitCurrent = () => {
    const tab = tabsRef.current.find((x) => x.key === curRef.current);
    if (!tab || !tab.started) return;
    try {
      tab.fit.fit();
    } catch {
      /* not measurable yet */
    }
  };
  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      fitCurrent();
      tabsRef.current.find((x) => x.key === cur)?.term.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open, cur]);
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => fitCurrent());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // On a phone the soft keyboard covers the page without resizing it (iOS Safari, and Android Chrome
  // by default): the full-screen panel follows the part that can be seen, so the key row sits on the
  // keyboard and the shell is told the rows above it. data-kb marks the keyboard as up.
  useEffect(() => {
    const vv = window.visualViewport;
    const el = panelRef.current;
    if (!open || !vv || !el) return;
    const apply = () => {
      el.style.setProperty("--term-vh", `${vv.height}px`);
      el.style.setProperty("--term-top", `${vv.offsetTop}px`);
      if (window.innerHeight - vv.height > 120) el.dataset.kb = "";
      else delete el.dataset.kb;
    };
    apply();
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    return () => {
      vv.removeEventListener("resize", apply);
      vv.removeEventListener("scroll", apply);
      el.style.removeProperty("--term-vh");
      el.style.removeProperty("--term-top");
      delete el.dataset.kb;
    };
  }, [open]);
  // Every appearance change (mode, preset, preview) recolors the open terminals in place; the
  // sessions and their scrollback are untouched.
  useEffect(
    () =>
      onAppearance((a) => {
        const theme = themeOf(a);
        for (const tab of tabsRef.current) tab.term.options.theme = theme;
      }),
    [],
  );

  const connect = (tab: Tab) => {
    const { term } = tab;
    const link = new TerminalLink({
      base: baseOf(tab.machine),
      headers: () => passes.headers(tab.machine),
      size: () => ({ cols: term.cols, rows: term.rows }),
      slot: kept.slot(tab.slot, { name: tab.machine.name, ...(tab.machine.peer ? { peer: tab.machine.peer } : {}) }),
      draw: (data, drawn) => term.write(data, drawn),
      onError: (error) => term.write(red(error)),
      onState: (state) => {
        // Focused once: a session that comes back does not take the focus from where the person is.
        const first = state === "open" && !tab.shown;
        bump(tab, { state, ...(state === "open" ? { found: false, shown: true } : {}) });
        if (first && curRef.current === tab.key) term.focus();
        if (state === "open") void load();
      },
      onEnded: (e) => {
        if (tab.gone) return;
        // Remembered from before this page, and over: nothing of it was on the screen, so there is nothing to say.
        if (tab.found && e.kind === "gone") return closeTab(tab);
        const tt = tRef.current;
        if (e.kind === "exit") term.write(dim(tt("term.exited", { code: e.code ?? "signal" })) + (e.detail ? red(e.detail) : ""));
        else if (e.kind === "closed") {
          if (e.reason) term.write(dim(CLOSED_REASON[e.reason] ? tt(CLOSED_REASON[e.reason]!) : e.reason));
        } else if (e.kind === "gone") term.write(dim(tt("term.gone")));
        else term.write(red(e.error));
        if (e.kind === "passphrase") {
          passes.forget(tab.machine);
          if (machineRef.current === tab.machine.name) setPass("");
          else if (tab.link?.resumes) setMachine(tab.machine.name); // the form is about the picked machine
          setNeedPass({ machine: tab.machine.name, error: e.error });
        }
        bump(tab, { locked: e.kind === "passphrase" });
        void load();
      },
    });
    tab.link = link;
    const enc = new TextEncoder();
    term.onData((d) => {
      // A Ctrl or Alt armed on the key row applies to the next character from the keyboard.
      const { data, spent } = typedSequence(d, modsRef.current);
      if (spent) disarm();
      if (!link.send(enc.encode(data))) bump(tab, { say: { kind: "paste-too-long" } });
    });
    term.onBinary((d) => link.send(Uint8Array.from(d, (ch) => ch.charCodeAt(0))));
    term.onResize(({ cols, rows }) => link.resize(cols, rows));
    link.start();
  };

  /** The pane's ref callback: open the xterm in it once, fit, then connect. */
  const mount = (tab: Tab, el: HTMLDivElement | null) => {
    if (!el || tab.started) return;
    tab.started = true;
    tab.term.open(el);
    requestAnimationFrame(() => {
      try {
        tab.fit.fit();
      } catch {
        /* hidden */
      }
      tab.term.focus();
      connect(tab);
    });
  };

  // The machine a new session goes to; the passphrase form is about this one.
  const selected = status?.machines.find((x) => x.name === machine) ?? status?.machines.find((x) => x.enabled);
  const refused = needPass && needPass.machine === selected?.name ? needPass : null;

  const newTab = () => {
    const m = selected;
    if (!m) return;
    if (!m.enabled) {
      setErr(t("term.disabled", { name: m.name }));
      return;
    }
    addTab(m);
    setErr("");
  };

  /** A tab on `m`, for a new session or for the one remembered in `slot`. */
  const addTab = (m: Machine, slot?: string) => {
    const term = new XTerm({ cursorBlink: true, fontSize: 13, fontFamily: FONT, theme: themeOf(), scrollback: 5000, convertEol: false, allowProposedApi: true });
    takeCellWidths(term);
    const fit = new FitAddon();
    term.loadAddon(fit);
    const key = `${m.name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const tab: Tab = { key, machine: m, n: (counters.current[m.name] = (counters.current[m.name] ?? 0) + 1), term, fit, state: "connecting", started: false, slot: slot ?? SLOT + key, ...(slot ? { found: true } : {}) };
    takeCopies(term, (text) => bump(tab, { say: afterCopy(text, tab.say) }));
    takeClipboardKeys(term, (text) => bump(tab, { say: { kind: "copy", text } }));
    setTabs((all) => [...all, tab]);
    setCur(tab.key);
  };

  // The sessions this browser tab had before its page was loaded anew (iOS throws one away in the background).
  const recalled = useRef(false);
  useEffect(() => {
    if (!open || recalled.current) return;
    recalled.current = true;
    for (const { name: slot, about } of kept.list(SLOT)) {
      if (typeof about.name !== "string") continue;
      addTab({ name: about.name, ...(typeof about.peer === "string" ? { peer: about.peer } : {}), enabled: true, health: "ok" }, slot);
    }
  }, [open]);

  // Closing a tab ends its shell and what runs in it: a live session asks once more, in place (the
  // shared ConfirmButton); a session already closed just leaves.
  const closeTab = (tab: Tab) => {
    tab.gone = true;
    tab.link?.close();
    tab.term.dispose();
    setTabs((all) => {
      const rest = all.filter((x) => x !== tab);
      if (curRef.current === tab.key) setCur(rest.at(-1)?.key ?? null);
      return rest;
    });
    void load();
  };

  const disarm = () => {
    modsRef.current = NO_MODIFIERS;
    setMods(NO_MODIFIERS);
  };

  /** A key of the phone's row, for the current tab. */
  const pressKey = (k: TerminalKey) => {
    const tab = tabsRef.current.find((x) => x.key === curRef.current);
    if (!tab) return;
    if (k.kind.type === "modifier") {
      const next = { ...modsRef.current, [k.kind.which]: !modsRef.current[k.kind.which] };
      modsRef.current = next;
      setMods(next);
      return;
    }
    if (k.kind.type === "hideKeyboard") {
      tab.term.blur();
      return;
    }
    const m = modsRef.current;
    // Spent before the input goes out, so onData does not apply them a second time.
    if (m.ctrl || m.alt) disarm();
    const seq = keySequence(k, tab.term.modes.applicationCursorKeysMode, m);
    // As typed input: the view scrolls to the bottom and a selection clears.
    if (seq) tab.term.input(seq);
  };

  const unlock = () => {
    if (!selected) return;
    passes.keep(selected, pass);
    setPass("");
    setNeedPass((n) => (n?.machine === selected.name ? null : n));
    // A session that waits for it goes on; else it was typed for a new one.
    const waiting = tabsRef.current.filter((x) => x.locked && x.machine.name === selected.name && x.link?.resumes);
    for (const tab of waiting) {
      tab.locked = false;
      tab.link?.start();
    }
    if (!waiting.length) newTab();
  };

  const label = (m: Machine) => (m.peer ? m.name : t("term.thisMachine", { name: m.name }));
  const current = tabs.find((x) => x.key === cur);
  const machines = offlineLast(status?.machines ?? [], (m) => m.health === "ok");
  const localOff = status && !status.enabled && machines.every((m) => !m.enabled);

  return (
    <Window
      open={open}
      onClose={onClose}
      keepMounted
      size="l"
      className="term"
      surfaceRef={panelRef}
      title={t("term.title")}
      subtitle={status ? `${t("term.openCount", { n: status.sessions.length + tabs.filter((x) => x.machine.peer && (x.state === "open" || x.state === "lost")).length })}${status.idleMs ? ` · ${t("term.idleAfter", { idle: fmtDuration(status.idleMs, lang) })}` : ""}` : ""}
      // Escape belongs to the shell while the terminal has the focus; elsewhere in the window it
      // closes the session list, then the window.
      onEscape={() => !!document.activeElement?.closest(".xterm") || (hist ? (setHist(false), true) : false)}
      actions={
        <>
          <select className="setselect chat-model" value={machine} onChange={(e) => { setMachine(e.target.value); setPass(""); }} title={t("term.machine")} aria-label={t("term.machine")} disabled={!machines.length}>
            {machines.map((m) => (
              <option key={m.name} value={m.name} disabled={!m.enabled || m.health !== "ok"}>
                {label(m)}
                {!m.enabled ? ` · ${t("term.off")}` : m.health !== "ok" ? ` · ${t("status.down")}` : ""}
              </option>
            ))}
          </select>
          <IconButton
            icon="plus"
            className="term-new"
            label={t("term.new")}
            // Focus moves to the new terminal; left on the button, a space or enter typed early would open another session.
            onClick={(e) => {
              e.currentTarget.blur();
              newTab();
            }}
            disabled={!machines.some((m) => m.enabled)}
          />
          <IconButton icon="history" label={t("term.history")} pressed={hist} onClick={() => setHist((h) => !h)} />
        </>
      }
    >
        {tabs.length > 0 && (
          <div className="seg term-tabs" role="tablist" aria-label={t("term.sessions")} onKeyDown={(e) => onTabKeys(e, (i) => tabs[i] && setCur(tabs[i]!.key))}>
            {tabs.map((tab) => (
              <div
                key={tab.key}
                role="tab"
                aria-selected={tab.key === cur}
                tabIndex={tab.key === cur ? 0 : -1}
                className={`term-tab ${tab.key === cur ? "on" : ""} ${tab.state}`}
                onClick={() => setCur(tab.key)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                  e.preventDefault();
                  setCur(tab.key);
                }}
                title={label(tab.machine)}
              >
                <i />
                {tab.machine.name} #{tab.n}
                {tab.state === "open" || tab.state === "lost" ? (
                  <ConfirmButton className="term-tab-x" label="✕" title={t("term.closeTab")} ask={t("term.closeConfirm")} onConfirm={() => closeTab(tab)} />
                ) : (
                  <button type="button" className="term-tab-x" title={t("term.closeTab")} aria-label={t("term.closeTab")} onClick={(e) => { e.stopPropagation(); closeTab(tab); }}>
                    ✕
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {(refused || (status?.passphrase && selected && !selected.peer && !passes.has(selected))) && (
          <form
            className="term-pass"
            onSubmit={(e) => {
              e.preventDefault();
              unlock();
            }}
          >
            <span className="setnote">{refused && refused.error !== "passphrase required" ? refused.error : t("term.passphraseHint")}</span>
            <div className="term-pass-row">
              <input className="field sm" type="password" autoComplete="off" value={pass} placeholder={t("term.passphrase")} aria-label={t("term.passphrase")} onChange={(e) => setPass(e.target.value)} />
              <button type="submit" className="btn2 sm primary" disabled={!pass}>
                {t("term.unlock")}
              </button>
            </div>
          </form>
        )}
        {hist && (
          <div className="term-hist">
            <p className="sethead">{t("term.history")}</p>
            {!status?.recent.length && <EmptyState small title={t("term.noHistory")} />}
            {status?.recent.map((r) => {
              const waits = status.sessions.find((x) => x.id === r.id && x.state === "kept");
              return (
              <div key={r.id} className="runrow" title={`${r.agent}\n${r.bytesIn} B in · ${r.bytesOut} B out`}>
                <div className="run-line">
                  <span className={`status ${waits ? "paused" : r.endedAt === undefined ? "running" : r.reason === "exit" && r.exitCode === 0 ? "ok" : r.reason === "exit" ? "down" : "paused"}`}>
                    <i />
                    {waits ? t("term.waits", { until: dateTime(waits.keptUntil ?? 0, lang) }) : r.endedAt === undefined ? t("term.open") : r.reason === "exit" ? t("term.exitCode", { code: r.exitCode ?? "signal" }) : (CLOSED_REASON[r.reason ?? ""] ? t(CLOSED_REASON[r.reason ?? ""]!) : (r.reason ?? ""))}
                  </span>
                  <span className="run-time" title={dateTime(r.startedAt, lang)}>
                    {relTime(r.startedAt, lang)}
                  </span>
                  {r.endedAt !== undefined && <span className="run-dur">{fmtDuration(r.endedAt - r.startedAt, lang)}</span>}
                  {waits && <ConfirmButton className="btn2 sm" label={t("term.end")} title={t("term.closeTab")} ask={t("term.closeConfirm")} onConfirm={() => void fetch(`/api/terminal/sessions/${r.id}`, { method: "DELETE" }).then(load)} />}
                </div>
              </div>
              );
            })}
          </div>
        )}
        <div className="term-body" ref={bodyRef}>
          {err && <Notice tone="danger" className="term-msg">{err}</Notice>}
          {!err && status === null && <Loading className="term-msg" />}
          {!err && localOff && !tabs.length && <EmptyState className="term-msg" title={t("term.disabled", { name: machines[0]?.name ?? "" })} />}
          {!err && status && !localOff && !tabs.length && <EmptyState className="term-msg" title={t("term.empty")} />}
          {tabs.map((tab) => (
            <div key={tab.key} className={`term-pane ${tab.key === cur ? "" : "hidden"}`} ref={(el) => mount(tab, el)} />
          ))}
          {current && <TerminalNotice say={current.say} onDone={() => bump(current, { say: undefined })} t={t} />}
          {current && (current.state === "connecting" || current.state === "lost") && (
            <span className={`term-state ${current.state}`} role="status">
              {t(current.state === "lost" ? "term.lost" : "term.connecting")}
            </span>
          )}
        </div>
        <p className="term-note">{t("term.securityNote")}</p>
        {current && <TerminalKeyRow mods={mods} onKey={pressKey} t={t} />}
    </Window>
  );
}
