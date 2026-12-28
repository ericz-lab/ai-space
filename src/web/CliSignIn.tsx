import { useEffect, useRef, useState } from "react";
import { isLoopbackHost } from "../space/develop/preview-rules.ts";
import type { CliLogin } from "../space/runtimes/login.ts";
import { getJson, sendJson } from "./api.ts";
import { CopyButton } from "./develop/transcript/Markdown.tsx";
import { useLang } from "./i18n.ts";
import type { Key } from "./messages.ts";
import { pollWhileVisible } from "./poll.ts";
import { Spinner } from "./States.tsx";

/**
 * Signing in to an agent CLI from the page (docs/runtimes.md#signing-in): the start page's card and
 * Settings → Models. The Server runs the CLI's own sign-in on its machine; the person signs in on the
 * vendor's page, in a browser, and this follows it to the end.
 */

/** The CLIs it works for, with the command that does the same in a terminal. The others sign in in themselves. */
export const SIGN_IN: Record<string, string> = { "claude-code": "claude auth login", "codex-cli": "codex login" };

const POLL_MS = 1500;
const running = (l: CliLogin | null) => l?.state === "starting" || l?.state === "waiting" || l?.state === "checking";

export type SignInNow = {
  login: CliLogin | null;
  /** Why the last request did not go through. */
  error: string;
  /** `here` given: the other way than the one that runs, picked in it. */
  start: (kind: string, here?: boolean) => Promise<void>;
  code: (code: string) => Promise<void>;
  cancel: () => Promise<void>;
};

/** `onDone` runs once for each sign-in that was finished, with its kind. */
export function useCliSignIn(onDone: (kind: string) => void): SignInNow {
  const [login, setLogin] = useState<CliLogin | null>(null);
  const [error, setError] = useState("");
  const done = useRef(onDone);
  done.current = onDone;
  const kind = login?.kind;
  const active = running(login);
  const ask = async (what: () => Promise<unknown>) => {
    setError("");
    try {
      await what();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  // One that was begun before the page was loaded again goes on.
  useEffect(() => {
    getJson<{ logins: CliLogin[] }>("/api/model/login").then(
      (a) => setLogin((now) => now ?? a.logins.find(running) ?? null),
      () => {},
    );
  }, []);
  useEffect(() => {
    if (!active) return;
    let gone = false;
    const read = () =>
      getJson<{ logins: CliLogin[] }>("/api/model/login").then(
        (a) => {
          if (gone) return;
          const now = a.logins.find((l) => l.kind === kind) ?? null;
          setLogin(now?.state === "done" ? null : now);
          if (now?.state !== "done") return;
          gone = true;
          done.current(now.kind);
        },
        () => {},
      );
    const stop = pollWhileVisible(read, POLL_MS);
    return () => {
      gone = true;
      stop();
    };
  }, [active, kind]);
  return {
    login,
    error,
    start: (kind, here = isLoopbackHost(location.hostname)) => ask(async () => setLogin((await sendJson<{ login: CliLogin }>("POST", "/api/model/login", { kind, here })).login)),
    code: (code) => ask(() => sendJson("POST", "/api/model/login/code", { kind, code }).then(() => setLogin((l) => l && { ...l, problem: undefined }))),
    cancel: () => ask(() => sendJson("DELETE", "/api/model/login", { kind }).finally(() => setLogin(null))),
  };
}

const PROBLEMS: Record<NonNullable<CliLogin["problem"]>, Key> = {
  "code-incomplete": "signin.codeIncomplete",
  "code-refused": "signin.codeRefused",
  expired: "signin.expired",
  network: "signin.network",
  region: "signin.region",
  unsure: "signin.unsure",
  other: "signin.other",
};

/** What the person has to do now, under the row it was begun from. */
export default function CliSignIn({ now, there }: { now: SignInNow; /** The other computer it runs on, by name; "" at that one. */ there: string }) {
  const { t } = useLang();
  const [code, setCode] = useState("");
  const [opened, setOpened] = useState(false);
  const { login, error } = now;
  if (!login) return error ? <p className="cli-signin err" role="alert">{error}</p> : null;
  const { state, here, url } = login;
  const command = SIGN_IN[login.kind]!;
  const problem = login.problem && t(PROBLEMS[login.problem], { said: login.said ?? "" });
  if (state === "failed")
    return (
      <div className="cli-signin" role="alert">
        <b>{t("signin.failed")}</b>
        <small>{problem}</small>
        <small>{t(there ? "signin.terminalThere" : "signin.terminal", { name: there })} <code>{command}</code> <CopyButton text={command} label={t("signin.copy")} /></small>
        <span className="cli-signin-acts">
          <button type="button" className="btn2" onClick={() => void now.start(login.kind, here)}>{t("signin.again")}</button>
          <button type="button" className="btn2" onClick={() => void now.cancel()}>{t("signin.cancel")}</button>
        </span>
      </div>
    );
  const cancel = <button type="button" className="btn2" onClick={() => void now.cancel()}>{t("signin.cancel")}</button>;
  if (state !== "waiting")
    return (
      <div className="cli-signin" role="status">
        <b><Spinner size="sm" /> {t(state === "checking" ? "signin.checking" : "signin.starting")}</b>
        {state === "starting" && <span className="cli-signin-acts">{cancel}</span>}
      </div>
    );
  const open = (label: Key, cls: string) => <a className={cls} href={url} target="_blank" rel="noreferrer" onClick={() => setOpened(true)}>{t(label)}</a>;
  // The page that was opened here says itself that it is done; one opened by its address shows a code instead.
  const takesCode = login.takesCode && (!here || opened || code !== "");
  return (
    <div className="cli-signin">
      <b role="status"><Spinner size="sm" /> {t(here ? "signin.opened" : login.code ? "signin.typeCode" : "signin.openPage")}</b>
      {login.code && <span className="cli-signin-code"><code>{login.code}</code><CopyButton text={login.code} label={t("signin.copy")} /></span>}
      <small>{t(here ? "signin.goesOn" : login.code ? "signin.codeYours" : "signin.bringCode")}</small>
      <span className="cli-signin-acts">
        {!here && open("signin.open", "btn2 primary")}
        {here && open("signin.notOpened", "btn2")}
        {here && login.kind === "codex-cli" && <button type="button" className="btn2" onClick={() => void now.start(login.kind, false)}>{t("signin.withCode")}</button>}
        {cancel}
      </span>
      {takesCode && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void now.code(code.trim()).then(() => setCode(""));
          }}
        >
          <input className="field sm" value={code} aria-label={t("signin.code")} placeholder={t("signin.code")} autoComplete="off" spellCheck={false} autoCapitalize="off" onChange={(e) => setCode(e.target.value)} />
          <button type="submit" className="btn2" disabled={code.trim().length < 4}>{t("signin.submit")}</button>
        </form>
      )}
      {(problem || error) && <small className="err" role="alert">{problem || error}</small>}
    </div>
  );
}
