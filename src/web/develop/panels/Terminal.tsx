import { useEffect, useRef, useState } from "react";
import { getJson } from "../../api.ts";
import { Glyph } from "../../Glyph.tsx";
import { type PanelProps, takeRequest } from "../DevelopPanels.tsx";
import { useLang } from "../../i18n.ts";
import TerminalKeyRow from "../../TerminalKeyRow.tsx";
import TerminalNotice from "../../TerminalNotice.tsx";
import type { TerminalKey } from "../../terminal-keys.ts";
import { typedCommand } from "./rules.ts";
import { type Live, closedNote, xtermLives } from "./xterm-live.ts";

/**
 * The Develop page's Terminal, a tab of the centre (docs/develop.md#terminal): a shell in the session's directory, by
 * the web terminal's own routes and gate (docs/terminal.md): the page asks for a session naming the
 * Develop session (`develop`), and the Space starts the shell in the directory it resolves for that id;
 * the browser never sends a path. Up to four shells a session, kept while the page is open (the xterm and
 * its socket of each live outside the tab, so switching tabs or sessions keeps them). Off on this
 * machine: the tab says how to turn it on. On a phone the terminal's key row sits under it.
 */

type Status = { enabled: boolean; passphrase: boolean; idleMs: number };

/** The shells by Develop session, for as long as the page is open. */
const shells = xtermLives("dp-term-host", "develop");
const { lives, mods } = shells;

/** Text typed into the shell as if pasted: never with Enter, so the person runs it. */
function typeInto(l: Live, text: string) {
  if (l.state === "open") {
    l.term.paste(text);
    l.term.focus();
  } else l.typed.push(text);
}

const connect = (session: number, key: number, l: Live, onPassphrase: (why: string) => void) =>
  shells.connect(key, l, {
    body: { develop: session },
    onPassphrase,
    onOpen: (x) => {
      for (const text of x.typed.splice(0)) x.term.paste(text);
    },
    onClose: (x) => x.term.write("\r\n\x1b[2m[closed]\x1b[0m\r\n"),
  });

/**
 * Several shells per session (Orca's terminal tabs): the first keyed by the session's id, as
 * before, the others by a negative key of their own. Kept while the page is open.
 */
export const MAX_SHELLS = 4;
const shellKey = (session: number, n: number) => (n === 0 ? session : -(session * 100 + n));
/** The numbers of the session's other shells the browser tab had before the page was loaded anew. */
const rememberedShells = (session: number) => shells.remembered().map((k) => -k - session * 100).filter((n) => n > 0 && n < 100);
const tabsOf = new Map<number, { list: number[]; active: number }>();
const tabs = (session: number) => {
  let x = tabsOf.get(session);
  if (!x) tabsOf.set(session, (x = { list: [0, ...rememberedShells(session).sort((a, b) => a - b)], active: 0 }));
  return x;
};

export default function TerminalPanel({ session, request }: PanelProps) {
  const { t } = useLang();
  const [status, setStatus] = useState<Status | null>(null);
  const [err, setErr] = useState("");
  const [needPass, setNeedPass] = useState<string | null>(null);
  const [pass, setPass] = useState("");
  const [, render] = useState(0);
  const [m, setM] = useState(mods.value);
  const mine = tabs(session.id);
  const key = shellKey(session.id, mine.active);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    getJson<Status>("/api/terminal").then(setStatus, (e: Error) => setErr(e.message));
    mods.listeners.add(setM);
    return () => void mods.listeners.delete(setM);
  }, []);

  const ready = !!status?.enabled && (!status.passphrase || !!shells.passphrase) && needPass === null;
  // The session's shell, put in the tab while it shows; started the first time.
  useEffect(() => {
    if (!ready || !box.current) return;
    return shells.attach(key, box.current, () => render((n) => n + 1), (l) => {
      if (shells.idle(l)) connect(session.id, key, l, setNeedPass);
    });
  }, [ready, key]);
  // runInTerminal: typed, not run.
  useEffect(() => {
    const r = takeRequest(request, "run");
    if (r) typeInto(shells.liveFor(key), typedCommand(r.command));
  }, [request?.at]);

  const l = lives.get(key);
  const add = () => {
    if (mine.list.length >= MAX_SHELLS) return;
    const n = Math.max(...mine.list) + 1;
    mine.list = [...mine.list, n];
    mine.active = n;
    render((x) => x + 1);
  };
  const close = (n: number) => {
    if (n === 0) return;
    shells.drop(shellKey(session.id, n));
    mine.list = mine.list.filter((x) => x !== n);
    if (mine.active === n) mine.active = mine.list[mine.list.length - 1] ?? 0;
    render((x) => x + 1);
  };
  const restart = () => {
    if (!l) return;
    if (!l.link?.resumes) shells.again(l);
    connect(session.id, key, l, setNeedPass);
  };
  const pressKey = (k: TerminalKey) => shells.pressKey(l, k);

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
  if ((status.passphrase && !shells.passphrase) || needPass !== null) {
    return (
      <form
        className="dp-pad dp-pass"
        data-tab="terminal"
        onSubmit={(e) => {
          e.preventDefault();
          shells.passphrase = pass;
          setPass("");
          setNeedPass(null);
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
      <div className="dp-term-tabs" role="tablist" aria-label={t("develop.p.shells")}>
        {mine.list.map((n, i) => (
          <span key={n} className={`dp-term-tab${n === mine.active ? " on" : ""}`}>
            <button type="button" role="tab" aria-selected={n === mine.active} onClick={() => ((mine.active = n), render((x) => x + 1))}>{t("develop.p.shell", { n: i + 1 })}</button>
            {n !== 0 && <button type="button" className="dp-term-tab-x" aria-label={t("develop.p.shellClose", { n: i + 1 })} title={t("develop.p.shellClose", { n: i + 1 })} onClick={() => close(n)}><Glyph name="close" size={9} weight={1.6} /></button>}
          </span>
        ))}
        {mine.list.length < MAX_SHELLS && <button type="button" className="dp-term-add" aria-label={t("develop.p.shellAdd")} title={t("develop.p.shellAdd")} onClick={add}><Glyph name="plus" size={12} /></button>}
      </div>
      <div className="dp-term-bar">
        <span className={`dp-term-dot ${l?.state ?? "connecting"}`} aria-hidden="true" />
        <span className="dp-term-where" title={session.cwd}>{session.cwd}</span>
        {l?.state === "closed" && (
          <button type="button" className="btn2 sm" onClick={restart}>{t("develop.p.termRestart")}</button>
        )}
      </div>
      {l?.state === "lost" && <p className="develop-quiet dp-pad-x" role="status">{t("term.lost")}</p>}
      {l?.state === "closed" && l.note && <p className="develop-quiet dp-pad-x">{closedNote(l.note, t)}</p>}
      <div className="dp-term-box" ref={box}>
        <TerminalNotice say={l?.say} onDone={() => l && shells.say(l, undefined)} t={t} />
      </div>
      <TerminalKeyRow mods={m} onKey={pressKey} t={t} />
    </div>
  );
}
