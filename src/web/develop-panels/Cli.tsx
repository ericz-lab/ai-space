import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { fieldsOrNull } from "../../space/decode.ts";
import { getJson } from "../api.ts";
import type { SessionView } from "../develop-api.ts";
import { useLang } from "../i18n.ts";
import TerminalKeyRow from "../TerminalKeyRow.tsx";
import { type Modifiers, NO_MODIFIERS, type TerminalKey, keySequence, typedSequence } from "../terminal-keys.ts";
import { currentAppearance, luminance, onAppearance } from "../theme.ts";
import { cliBlocked } from "./cli-rules.ts";

/**
 * Chat or CLI on the Develop page (docs/develop.md#chat-or-cli): the switch in the session's head,
 * the CLI's screen in the conversation's place (a sheet on a phone), the bar that stands in for the
 * message box while the CLI holds the conversation, and the transcript's mark of a stretch spent
 * there. The CLI runs in a terminal session the Space starts for the Develop session
 * (`POST /api/terminal/sessions { develop, cli: true }`, the terminal's own gate); the browser names
 * the session, never a command.
 */

type Live = { term: XTerm; fit: FitAddon; host: HTMLDivElement; ws?: WebSocket; state: "connecting" | "open" | "closed"; note: string; seen: Set<() => void> };

/** The CLI screens by Develop session while the page is open (switching sessions keeps them). */
const lives = new Map<number, Live>();
/** The terminal's passphrase typed here, in memory only (docs/terminal.md#trust-boundary). */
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

const mods = {
  value: NO_MODIFIERS as Modifiers,
  listeners: new Set<(m: Modifiers) => void>(),
  set(m: Modifiers) {
    this.value = m;
    for (const f of this.listeners) f(m);
  },
};

function connect(session: number, l: Live, onPassphrase: (why: string) => void, onEnded: () => void) {
  bump(l, { state: "connecting", note: "" });
  const { term } = l;
  void (async () => {
    let ticket: string;
    try {
      const r = await fetch("/api/terminal/sessions", { method: "POST", headers: { "content-type": "application/json", ...(passphrase ? { "x-terminal-passphrase": passphrase } : {}) }, body: JSON.stringify({ cols: term.cols, rows: term.rows, develop: session, cli: true }) });
      const j = fieldsOrNull(await r.json().catch(() => null)) ?? {};
      const error = typeof j.error === "string" ? j.error : "";
      if (!r.ok || j.ok !== true || typeof j.ticket !== "string") {
        if (r.status === 401) {
          passphrase = "";
          onPassphrase(error || "passphrase required");
          bump(l, { state: "closed", note: "" });
          return;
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
      term.focus();
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") term.write(new Uint8Array(e.data as ArrayBuffer));
    };
    ws.onclose = (e) => {
      if (l.ws === ws) bump(l, { state: "closed", note: e.reason && e.reason !== "exit" ? e.reason : "" });
      onEnded();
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

function liveFor(session: number): Live {
  let l = lives.get(session);
  if (!l) {
    const term = new XTerm({ cursorBlink: true, fontSize: 13, fontFamily: FONT, theme: themeOf(), scrollback: 5000 });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const host = document.createElement("div");
    host.className = "dcli-term-host";
    l = { term, fit, host, state: "closed", note: "", seen: new Set() };
    lives.set(session, l);
  }
  return l;
}

/** Forget a session's CLI screen once the chat has it back. */
export function dropCliScreen(session: number) {
  const l = lives.get(session);
  if (!l || l.state !== "closed") return;
  lives.delete(session);
  l.term.dispose();
  l.host.remove();
}

// ------------------------------------------------------------------ the switch

/**
 * Chat | CLI in the session's head. A CLI that cannot open stays pressable (`aria-disabled`): a press
 * says why under the switch, which a phone has no hover for.
 */
export function CliSwitch({ session, mode, running, onCli, onChat, busy }: { session: SessionView; mode: "chat" | "cli"; running: boolean; onCli: () => void; onChat: () => void; busy: boolean }) {
  const { t } = useLang();
  const [why, setWhy] = useState(false);
  const blocked = mode === "chat" ? cliBlocked(session.cli, running, session.missing) : null;
  useEffect(() => setWhy(false), [session.id, blocked]);
  return (
    <div className="dcli-switch-wrap">
      <div className="dcli-switch" role="group" aria-label={t("develop.cli.switch")}>
        <button type="button" className={mode === "chat" ? "on" : ""} aria-pressed={mode === "chat"} disabled={busy} onClick={() => mode === "cli" && onChat()}>
          {t("develop.cli.chat")}
        </button>
        <button
          type="button"
          className={mode === "cli" ? "on" : ""}
          aria-pressed={mode === "cli"}
          aria-disabled={busy || !!blocked}
          title={blocked ? t(blocked) : undefined}
          disabled={busy}
          onClick={() => (blocked ? setWhy(!why) : mode === "chat" && onCli())}
        >
          {t("develop.cli.cli")}
        </button>
      </div>
      {why && blocked && (
        <p className="dcli-why" role="status">
          {t(blocked)}
        </p>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ the bar in the message box's place

export function CliBar({ onBack, busy }: { onBack: () => void; busy: boolean }) {
  const { t } = useLang();
  return (
    <div className="dcli-bar" role="status">
      <div>
        <p className="dcli-bar-title">{t("develop.cli.openHere")}</p>
        <p className="develop-quiet">{t("develop.cli.openHint")}</p>
      </div>
      <button type="button" className="btn2 primary" disabled={busy} onClick={onBack}>
        {t(busy ? "develop.cli.backing" : "develop.cli.back")}
      </button>
    </div>
  );
}

// ------------------------------------------------------------------ the screen

/**
 * The CLI's screen. `start` is set when this page asked for the CLI (the switch); without it (opened
 * elsewhere) the pane says so and offers only Back to chat. `onEnded` when its socket closed.
 */
export function CliPane({ session, start, onEnded }: { session: SessionView; start: boolean; onEnded: () => void }) {
  const { t } = useLang();
  const [status, setStatus] = useState<{ enabled: boolean; passphrase: boolean } | null>(null);
  const [needPass, setNeedPass] = useState<string | null>(null);
  const [pass, setPass] = useState("");
  const [, render] = useState(0);
  const [m, setM] = useState(mods.value);
  const box = useRef<HTMLDivElement>(null);
  const ended = useRef(onEnded);
  ended.current = onEnded;

  useEffect(() => {
    getJson<{ enabled: boolean; passphrase: boolean }>("/api/terminal").then(setStatus, () => setStatus({ enabled: false, passphrase: false }));
    mods.listeners.add(setM);
    return () => void mods.listeners.delete(setM);
  }, []);

  const mine = start || lives.has(session.id);
  const ready = mine && !!status?.enabled && (!status.passphrase || !!passphrase) && needPass === null;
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
      if (l.state === "closed" && !l.ws && start) connect(session.id, l, setNeedPass, () => ended.current());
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

  const l = lives.get(session.id);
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

  let body: React.ReactNode;
  if (!mine) body = <p className="develop-quiet dcli-pad">{t("develop.cli.elsewhere")}</p>;
  else if (!status) body = <p className="develop-quiet dcli-pad">{t("develop.cli.starting")}</p>;
  else if ((status.passphrase && !passphrase) || needPass !== null) {
    body = (
      <form
        className="dcli-pad dp-pass"
        onSubmit={(e) => {
          e.preventDefault();
          passphrase = pass;
          setPass("");
          setNeedPass(null);
          const live = lives.get(session.id);
          if (live && live.state === "closed") live.ws = undefined;
        }}
      >
        <label htmlFor="dcli-pass">{t("term.passphrase")}</label>
        <p className="develop-quiet">{needPass && needPass !== "passphrase required" ? needPass : t("term.passphraseHint")}</p>
        <div className="dp-pass-row">
          <input id="dcli-pass" type="password" autoComplete="off" value={pass} onChange={(e) => setPass(e.target.value)} />
          <button type="submit" className="btn2 sm primary" disabled={!pass}>{t("term.unlock")}</button>
        </div>
      </form>
    );
  } else body = null;

  return (
    <section className="dcli-pane" aria-label={t("develop.cli.openHere")}>
      <div className="dcli-pane-bar">
        <span className={`dp-term-dot ${l?.state ?? "connecting"}`} aria-hidden="true" />
        <span className="dcli-pane-where" title={session.cwd}>
          {session.cli?.runtime ?? ""} · {session.cwd}
        </span>
      </div>
      {body}
      {l?.state === "closed" && <p className="develop-quiet dcli-pad-x">{l.note || t("develop.cli.catchingUp")}</p>}
      <div className="dcli-term-box" ref={box} hidden={!ready} />
      {ready && <TerminalKeyRow mods={m} onKey={pressKey} t={t} />}
    </section>
  );
}
