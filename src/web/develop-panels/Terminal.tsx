import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { fieldsOrNull } from "../../space/decode.ts";
import { getJson } from "../api.ts";
import { type PanelProps, takeRequest } from "../DevelopPanels.tsx";
import { useLang } from "../i18n.ts";
import TerminalKeyRow from "../TerminalKeyRow.tsx";
import { type Modifiers, NO_MODIFIERS, type TerminalKey, keySequence, typedSequence } from "../terminal-keys.ts";
import { currentAppearance, luminance, onAppearance } from "../theme.ts";
import { typedCommand } from "./rules.ts";

/**
 * The Develop page's Terminal tab (docs/develop.md#terminal): a shell in the session's directory, by
 * the web terminal's own routes and gate (docs/terminal.md): the page asks for a session naming the
 * Develop session (`develop`), and the Space starts the shell in the directory it resolves for that id;
 * the browser never sends a path. One shell per session, kept while the page is open (the xterm and
 * its socket live outside the tab, so switching tabs or closing the panels keeps them). Off on this
 * machine: the tab says how to turn it on. On a phone the terminal's key row sits under it.
 */

type Status = { enabled: boolean; passphrase: boolean; idleMs: number };
type Live = { term: XTerm; fit: FitAddon; host: HTMLDivElement; ws?: WebSocket; state: "connecting" | "open" | "closed"; note: string; typed: string[]; seen: Set<() => void> };

/** The shells by Develop session, for as long as the page is open. */
const lives = new Map<number, Live>();
/** The passphrase typed on this page, in memory only (docs/terminal.md#trust-boundary). */
let passphrase = "";

const FONT = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';
const themeOf = () => {
  const { terminal, terminalText, selection } = currentAppearance().resolved;
  const dark = luminance(terminal) < 0.3;
  return { background: terminal, foreground: terminalText, cursor: terminalText, cursorAccent: terminal, selectionBackground: selection, ...(dark ? { black: terminal } : { black: "#1d1d1f", white: "#e5e5ea", brightWhite: "#ffffff", yellow: "#b45309", brightYellow: "#d97706" }) };
};
onAppearance(() => {
  for (const l of lives.values()) l.term.options.theme = themeOf();
});

const bump = (l: Live, patch: Partial<Live>) => {
  Object.assign(l, patch);
  for (const f of l.seen) f();
};

/** Text typed into the shell as if pasted: never with Enter, so the person runs it. */
function typeInto(l: Live, text: string) {
  if (l.ws?.readyState === 1) {
    l.term.paste(text);
    l.term.focus();
  } else l.typed.push(text);
}

function connect(session: number, l: Live, onPassphrase: (why: string) => void) {
  bump(l, { state: "connecting", note: "" });
  const { term } = l;
  void (async () => {
    let ticket: string;
    try {
      const r = await fetch("/api/terminal/sessions", { method: "POST", headers: { "content-type": "application/json", ...(passphrase ? { "x-terminal-passphrase": passphrase } : {}) }, body: JSON.stringify({ cols: term.cols, rows: term.rows, develop: session }) });
      const j = fieldsOrNull(await r.json().catch(() => null)) ?? {};
      const error = typeof j.error === "string" ? j.error : "";
      if (!r.ok || j.ok !== true || typeof j.ticket !== "string") {
        if (r.status === 401) {
          passphrase = "";
          onPassphrase(error || "passphrase required");
        }
        throw new Error(error || `HTTP ${r.status}`);
      }
      ticket = j.ticket;
    } catch (e) {
      bump(l, { state: "closed", note: (e as Error).message });
      return;
    }
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/terminal/ws?ticket=${encodeURIComponent(ticket)}`);
    ws.binaryType = "arraybuffer";
    l.ws = ws;
    const enc = new TextEncoder();
    ws.onopen = () => {
      bump(l, { state: "open" });
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      for (const text of l.typed.splice(0)) term.paste(text);
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") term.write(new Uint8Array(e.data as ArrayBuffer));
    };
    ws.onclose = (e) => {
      if (l.ws === ws) bump(l, { state: "closed", note: e.reason || "" });
      term.write("\r\n\x1b[2m[closed]\x1b[0m\r\n");
    };
    const subs = [
      term.onData((d) => {
        const { data, spent } = typedSequence(d, mods.value);
        if (spent) mods.set(NO_MODIFIERS);
        if (ws.readyState === 1) ws.send(enc.encode(data));
      }),
      term.onBinary((d) => ws.readyState === 1 && ws.send(Uint8Array.from(d, (ch) => ch.charCodeAt(0)))),
      term.onResize(({ cols, rows }) => ws.readyState === 1 && ws.send(JSON.stringify({ type: "resize", cols, rows }))),
    ];
    ws.addEventListener("close", () => subs.forEach((s) => s.dispose()));
  })();
}

/** The sticky Ctrl and Alt of the key row, shared by the shells (one shows at a time). */
const mods = {
  value: NO_MODIFIERS as Modifiers,
  listeners: new Set<(m: Modifiers) => void>(),
  set(m: Modifiers) {
    this.value = m;
    for (const f of this.listeners) f(m);
  },
};

function liveFor(session: number): Live {
  let l = lives.get(session);
  if (!l) {
    const term = new XTerm({ cursorBlink: true, fontSize: 13, fontFamily: FONT, theme: themeOf(), scrollback: 5000 });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const host = document.createElement("div");
    host.className = "dp-term-host";
    l = { term, fit, host, state: "closed", note: "", typed: [], seen: new Set() };
    lives.set(session, l);
  }
  return l;
}

export default function TerminalPanel({ session, request }: PanelProps) {
  const { t } = useLang();
  const [status, setStatus] = useState<Status | null>(null);
  const [err, setErr] = useState("");
  const [needPass, setNeedPass] = useState<string | null>(null);
  const [pass, setPass] = useState("");
  const [, render] = useState(0);
  const [m, setM] = useState(mods.value);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    getJson<Status>("/api/terminal").then(setStatus, (e: Error) => setErr(e.message));
    mods.listeners.add(setM);
    return () => void mods.listeners.delete(setM);
  }, []);

  const ready = !!status?.enabled && (!status.passphrase || !!passphrase) && needPass === null;
  // The session's shell, put in the tab while it shows; started the first time.
  useEffect(() => {
    if (!ready || !box.current) return;
    const l = liveFor(session.id);
    const tick = () => render((n) => n + 1);
    l.seen.add(tick);
    box.current.appendChild(l.host);
    if (!l.term.element) l.term.open(l.host);
    const fit = () => {
      try {
        l.fit.fit();
      } catch {
        /* not measurable yet */
      }
    };
    const raf = requestAnimationFrame(() => {
      fit();
      if (l.state === "closed" && !l.ws) connect(session.id, l, setNeedPass);
      l.term.focus();
    });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    ro?.observe(box.current);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      l.seen.delete(tick);
      l.host.remove();
    };
  }, [ready, session.id]);
  // runInTerminal: typed, not run.
  useEffect(() => {
    const r = takeRequest(request, "run");
    if (r) typeInto(liveFor(session.id), typedCommand(r.command));
  }, [request?.at]);

  const l = lives.get(session.id);
  const restart = () => {
    if (!l) return;
    l.ws = undefined;
    l.term.reset();
    connect(session.id, l, setNeedPass);
  };
  const pressKey = (k: TerminalKey) => {
    if (!l) return;
    if (k.kind.type === "modifier") {
      mods.set({ ...mods.value, [k.kind.which]: !mods.value[k.kind.which] });
      return;
    }
    if (k.kind.type === "hideKeyboard") {
      l.term.blur();
      return;
    }
    const cur = mods.value;
    if (cur.ctrl || cur.alt) mods.set(NO_MODIFIERS);
    const seq = keySequence(k, l.term.modes.applicationCursorKeysMode, cur);
    if (seq) l.term.input(seq);
  };

  if (err) return <p className="develop-err dp-pad-x" role="alert">{err}</p>;
  if (!status) return <p className="develop-quiet dp-pad">{t("develop.p.reading")}</p>;
  if (!status.enabled) {
    return (
      <div className="dp-pad" data-tab="terminal">
        <p className="develop-panel-title">{t("develop.p.termOff")}</p>
        <p className="develop-quiet">{t("develop.p.termOffHint")}</p>
        <pre className="dp-snippet">SPACE_TERMINAL_ENABLED=1{"\n"}# SPACE_TERMINAL_PASSPHRASE=…</pre>
        <p className="develop-quiet">{t("develop.p.termOffMore")}</p>
      </div>
    );
  }
  if ((status.passphrase && !passphrase) || needPass !== null) {
    return (
      <form
        className="dp-pad dp-pass"
        data-tab="terminal"
        onSubmit={(e) => {
          e.preventDefault();
          passphrase = pass;
          setPass("");
          setNeedPass(null);
          const live = lives.get(session.id);
          if (live && live.state === "closed") live.ws = undefined;
        }}
      >
        <label htmlFor="dp-term-pass">{t("term.passphrase")}</label>
        <p className="develop-quiet">{needPass && needPass !== "passphrase required" ? needPass : t("term.passphraseHint")}</p>
        <div className="dp-pass-row">
          <input id="dp-term-pass" type="password" autoComplete="off" value={pass} onChange={(e) => setPass(e.target.value)} />
          <button type="submit" className="btn2 sm primary" disabled={!pass}>{t("term.unlock")}</button>
        </div>
      </form>
    );
  }
  return (
    <div className="dp-term" data-tab="terminal">
      <div className="dp-term-bar">
        <span className={`dp-term-dot ${l?.state ?? "connecting"}`} aria-hidden="true" />
        <span className="dp-term-where" title={session.cwd}>{session.cwd}</span>
        {l?.state === "closed" && (
          <button type="button" className="btn2 sm" onClick={restart}>{t("develop.p.termRestart")}</button>
        )}
      </div>
      {l?.state === "closed" && l.note && <p className="develop-quiet dp-pad-x">{l.note}</p>}
      <div className="dp-term-box" ref={box} />
      <TerminalKeyRow mods={m} onKey={pressKey} t={t} />
    </div>
  );
}
