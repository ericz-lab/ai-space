import { useEffect, useRef, useState } from "react";
import { getJson } from "../../api.ts";
import type { SessionView } from "../develop-api.ts";
import { useLang } from "../../i18n.ts";
import TerminalKeyRow from "../../TerminalKeyRow.tsx";
import TerminalNotice from "../../TerminalNotice.tsx";
import type { TerminalKey } from "../../terminal-keys.ts";
import { cliBlocked } from "./cli-rules.ts";
import { type Live, closedNote, xtermLives } from "./xterm-live.ts";

/**
 * Chat or CLI on the Develop page (docs/develop.md#chat-or-cli): the switch in the session's head,
 * the CLI's screen in the conversation's place (a sheet on a phone), the bar that stands in for the
 * message box while the CLI holds the conversation, and the transcript's mark of a stretch spent
 * there. The CLI runs in a terminal session the Space starts for the Develop session
 * (`POST /api/terminal/sessions { develop, cli: true }`, the terminal's own gate); the browser names
 * the session, never a command.
 */

/** The CLI screens by Develop session while the page is open (switching sessions keeps them). */
const cli = xtermLives("dcli-term-host", "cli");
const { lives, mods } = cli;

const connect = (session: number, l: Live, onPassphrase: (why: string) => void, onEnded: () => void) =>
  cli.connect(session, l, { body: { develop: session, cli: true }, onPassphrase, onOpen: (x) => x.term.focus(), onClose: onEnded });

/** Forget a session's CLI screen once the chat has it back. */
export function dropCliScreen(session: number) {
  const l = lives.get(session);
  if (!l || l.state !== "closed") return;
  cli.drop(session);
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

  // Opened here, also before the system threw this page away in the background: the CLI is taken up again.
  const mine = start || lives.has(session.id) || cli.remembered().includes(session.id);
  const ready = mine && !!status?.enabled && (!status.passphrase || !!cli.passphrase) && needPass === null;
  useEffect(() => {
    if (!ready || !box.current) return;
    return cli.attach(session.id, box.current, () => render((n) => n + 1), (l) => {
      if (cli.idle(l) && (l.link || start || cli.remembered().includes(session.id))) connect(session.id, l, setNeedPass, () => ended.current());
    });
  }, [ready, session.id]);

  const l = lives.get(session.id);
  const pressKey = (k: TerminalKey) => cli.pressKey(l, k);

  let body: React.ReactNode;
  if (!mine) body = <p className="develop-quiet dcli-pad">{t("develop.cli.elsewhere")}</p>;
  else if (!status) body = <p className="develop-quiet dcli-pad">{t("develop.cli.starting")}</p>;
  else if ((status.passphrase && !cli.passphrase) || needPass !== null) {
    body = (
      <form
        className="dcli-pad dp-pass"
        onSubmit={(e) => {
          e.preventDefault();
          cli.passphrase = pass;
          setPass("");
          setNeedPass(null);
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
      {l?.state === "lost" && <p className="develop-quiet dcli-pad-x" role="status">{t("develop.cli.lost")}</p>}
      {l?.state === "closed" && <p className="develop-quiet dcli-pad-x">{closedNote(l.note, t) || t("develop.cli.catchingUp")}</p>}
      <div className="dcli-term-box" ref={box} hidden={!ready}>
        <TerminalNotice say={l?.say} onDone={() => l && cli.say(l, undefined)} t={t} />
      </div>
      {ready && <TerminalKeyRow mods={m} onKey={pressKey} t={t} />}
    </section>
  );
}
