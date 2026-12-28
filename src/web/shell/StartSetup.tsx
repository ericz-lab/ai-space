import { useState } from "react";
import type { Readiness, ReadinessAnswer } from "../../space/model/readiness.ts";
import type { CliInstall as Install } from "../../space/runtimes/install.ts";
import type { CliLogin } from "../../space/runtimes/login.ts";
import { getJson } from "../api.ts";
import CliInstall, { useCliInstall } from "../CliInstall.tsx";
import CliSignIn, { SignInRefused, refusedWords, useCliSignIn } from "../CliSignIn.tsx";
import { CopyButton } from "../develop/transcript/Markdown.tsx";
import { untilTime } from "../format.ts";
import { restKind } from "../GatewaySettings.tsx";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { VendorMark } from "../VendorMark.tsx";
import { useShell } from "./context.ts";
import { type ReadinessNow, type SetupRow, setupRows, setupWords } from "./readiness.ts";

/**
 * On the start page while nothing on its machine can answer: what is missing, in the place of the page's
 * question, and the ways to change it, over the box (docs/unified-shell.md#as-built-the-start). The box
 * keeps what is written; only sending waits.
 */
export default function StartSetup({ now, ready, there, name, open, onOpen, refused, anyway, onAnyway, heading }: {
  now: Readiness;
  ready: ReadinessNow;
  /** The conversation runs on another computer than the one in front of the person. */
  there: boolean;
  /** That computer's name. */
  name: string;
  open: boolean;
  onOpen: (open: boolean) => void;
  /** A message was just held after another look. */
  refused: boolean;
  /** The person had messages sent all the same: what this machine says of itself may be wrong. */
  anyway: boolean;
  onAnyway: () => void;
  /** The page's own heading, kept while the card is put away; none beside an app. */
  heading: string | null;
}) {
  const { t } = useLang();
  const shell = useShell();
  const [others, setOthers] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const check = (looking: Promise<unknown>) => void looking.then(() => setAsked(true));
  // The Space looked again already. One nobody runs yet is run: that is what the person signed in for. Not beside
  // runtimes someone set up for it, which name another path: the row says so, and adding it is their choice.
  const signIn = useCliSignIn((kind) => check(ready.read().then((r) => (r?.clis.some((c) => c.kind === kind && c.signedIn && !c.configured && !c.misplaced) ? ready.use(kind) : r))));
  // The Space looked again already, and found it. The sign-in is begun before this page hears of it: the card is
  // another one from then on, and takes up what is under way.
  // Only on the page it was begun from: another that is open would open a sign-in nobody there asked for.
  const install = useCliInstall(async (kind, mine) => {
    const now = await getJson<ReadinessAnswer>("/api/model/readiness").then((a) => a.machines.find((m) => m.machine === ""), () => undefined);
    const cli = now?.clis.find((c) => c.kind === kind);
    if (mine && now?.canSend === false && now.state !== "needs-claude" && cli?.installed && !cli.signedIn) await signIn.start(kind);
    await ready.read();
  });
  if (anyway)
    return (
      <>
        {heading !== null && <h1>{heading}</h1>}
        <p className="tk-setup-line" role="status">{t("talk.setup.anywayOn")}</p>
      </>
    );
  if (!open)
    return (
      <>
        {heading !== null && <h1>{heading}</h1>}
        <p className="tk-setup-line">{t("talk.setup.line")} <button type="button" className="tk-link" onClick={() => onOpen(true)}>{t("talk.setup.now")}</button></p>
      </>
    );
  const words = setupWords(now, there);
  const vars = { name, vendor: now.refused.map((p) => p.vendor).join(", ") };
  const peer = now.machine !== "";
  const act = (row: SetupRow, first: boolean) => {
    const { act } = row;
    if (!act) return null;
    const cls = `tk-pill${first ? " ink" : ""}`;
    if (act.kind === "page") return <a className={cls} href={act.href} target="_blank" rel="noreferrer">{t(act.label)}</a>;
    // A peer's settings and runtimes are on the peer.
    if ((act.kind === "settings" || act.kind === "use") && peer) return null;
    const label = act.kind === "command" ? t(act.label, { name: act.name }) : t(act.label);
    if (act.kind === "use") return <button type="button" className={cls} disabled={ready.checking} onClick={() => check(ready.use(act.runtime))}>{label}</button>;
    if (act.kind === "install") return install.installs.some((i) => i.kind === act.runtime) ? null : <button type="button" className={cls} onClick={() => void install.start(act.runtime)}>{label}</button>;
    // A peer's sign-in is on the peer: there, the command is shown.
    if (act.kind === "command" && act.signIn && !peer) {
      const { signIn: kind } = act;
      return signIn.logins.some((l) => l.kind === kind) ? null : <button type="button" className={cls} onClick={() => void signIn.start(kind)}>{label}</button>;
    }
    if (act.kind === "command") return <button type="button" className={cls} aria-expanded={shown === row.key} onClick={() => setShown(shown === row.key ? null : row.key)}>{label}</button>;
    return <button type="button" className={cls} onClick={() => (act.kind === "others" ? setOthers(true) : act.kind === "settings" && shell.go({ at: "settings", section: act.section }))}>{label}</button>;
  };
  const says = (row: SetupRow) => (peer && row.act?.kind === "settings" ? t("talk.setup.keyThere", vars) : peer && row.act?.kind === "use" ? t("talk.setup.useThere", vars) : t(row.says, row.vars));
  const rows = setupRows(now, others);
  const signIns = (of: CliLogin[]) => of.map((l) => <div key={l.kind} className="tk-setup-signin"><CliSignIn now={signIn} login={l} there={there ? name : ""} /></div>);
  const kindOf = (row: SetupRow) => (row.act?.kind === "command" ? row.act.signIn : undefined);
  const signingIn = (row: SetupRow) => signIns(signIn.logins.filter((l) => l.kind === kindOf(row)));
  const installing = (of: Install[]) => of.map((i) => <div key={i.kind} className="tk-setup-signin"><CliInstall now={install} install={i} /></div>);
  return (
    <section className="tk-setup" aria-labelledby="tk-setup-title">
      <h1 id="tk-setup-title">{t(words.title, vars)}</h1>
      <p className="tk-from">{t(words.says, vars)}</p>
      <ul className="tk-setup-card">
        {rows.map((row, i) => (
          <li key={row.key}>
            <span className="tk-setup-mark" aria-hidden="true">{row.mark ? <VendorMark preset={row.mark} size={18} /> : <Glyph name={row.act?.kind === "others" ? "more" : "key"} size={16} />}</span>
            <div className="tk-setup-words"><strong>{row.name ?? (row.title && t(row.title))}</strong><small>{says(row)}</small></div>
            {act(row, i === 0)}
            {!peer && signingIn(row)}
            {row.act?.kind === "install" && installing(install.installs.filter((i) => row.act?.kind === "install" && i.kind === row.act.runtime))}
            {row.act?.kind === "command" && shown === row.key && (
              <div className="tk-setup-run">
                <small>{t(there ? "talk.setup.runThere" : "talk.setup.run", vars)}</small>
                <div><code>{row.act.command}</code><CopyButton text={row.act.command} label={t("talk.setup.copy")} /></div>
              </div>
            )}
          </li>
        ))}
      </ul>
      <p className="tk-setup-foot">
        <button type="button" className="tk-link" disabled={ready.checking} onClick={() => check(ready.recheck())}>{t(ready.checking ? "talk.setup.checking" : "talk.setup.check")}</button>
        <button type="button" className="tk-link" onClick={() => onOpen(false)}>{t("talk.setup.later")}</button>
      </p>
      {/* One begun from a row that is not shown now goes on, with its Cancel. */}
      {!peer && signIns(signIn.logins.filter((l) => !rows.some((row) => kindOf(row) === l.kind)))}
      {!peer && installing(install.installs.filter((i) => !rows.some((row) => row.act?.kind === "install" && row.act.runtime === i.kind)))}
      {install.failed && !install.installs.some((i) => i.kind === install.failed?.kind) && <p className="cli-signin err" role="alert">{install.failed.error}</p>}
      {signIn.failed && !signIn.logins.some((l) => l.kind === signIn.failed?.kind) && <SignInRefused failed={signIn.failed} />}
      {(asked || refused) && !ready.checking && (
        <p className="tk-setup-line" role="status">
          {ready.failed ? t("talk.setup.checkFailed", { error: refusedWords(ready.failed, t) }) : t(there ? "talk.setup.stillThere" : "talk.setup.still", vars)} <button type="button" className="tk-link" onClick={onAnyway}>{t("talk.setup.anyway")}</button>
        </p>
      )}
    </section>
  );
}

/** What could answer rests after a limit: said, and never in the way. */
export function StartLimited({ limited }: { limited: NonNullable<Readiness["limited"]> }) {
  const { t, lang } = useLang();
  return <p className="tk-setup-line">{t("talk.setup.limited", { name: limited.name, kind: restKind(limited.kind ?? "", t), time: untilTime(limited.until, lang) })}</p>;
}
