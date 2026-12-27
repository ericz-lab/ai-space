import { useState } from "react";
import { isLoopbackHost } from "../space/develop/preview-rules.ts";
import type { CliLogin } from "../space/runtimes/login.ts";
import { sendJson } from "./api.ts";
import { useFollowed } from "./cli-follow.ts";
import { CopyButton } from "./develop/transcript/Markdown.tsx";
import { useLang } from "./i18n.ts";
import type { Key } from "./messages.ts";
import { Spinner } from "./States.tsx";

/**
 * Signing in to an agent CLI from the page (docs/runtimes.md#signing-in): the start page's card and
 * Settings → Models. The Server runs the CLI's own sign-in on its machine; the person signs in on the
 * vendor's page, in a browser, and this follows it to the end.
 */

/** The CLIs it works for, with the command that does the same in a terminal. The others sign in in themselves. */
export const SIGN_IN: Record<string, string> = { "claude-code": "claude auth login", "codex-cli": "codex login" };

export type SignInNow = {
  login: CliLogin | null;
  /** Why the last request did not go through. */
  error: string;
  start: (kind: string, here?: boolean) => Promise<void>;
  code: (code: string) => Promise<void>;
  cancel: () => Promise<void>;
};

const PATH = "/api/model/login";

/** `onDone` runs once for each sign-in that was finished, with its kind. */
export function useCliSignIn(onDone: (kind: string) => void): SignInNow {
  const { now, set, error, ask } = useFollowed<CliLogin>(PATH, "logins", onDone);
  const kind = now?.kind;
  return {
    login: now,
    error,
    start: (kind, here = isLoopbackHost(location.hostname)) => ask(async () => set((await sendJson<{ login: CliLogin }>("POST", PATH, { kind, here })).login)),
    code: (code) => ask(() => sendJson("POST", `${PATH}/code`, { kind, code }).then(() => set((l) => l && { ...l, problem: undefined }))),
    cancel: () => ask(() => sendJson("DELETE", PATH, { kind }).finally(() => set(null))),
  };
}

const PROBLEMS: Record<NonNullable<CliLogin["problem"]>, Key> = {
  "code-incomplete": "signin.codeIncomplete",
  "code-refused": "signin.codeRefused",
  expired: "signin.expired",
  network: "signin.network",
  region: "signin.region",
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
