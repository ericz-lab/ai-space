import { useState } from "react";
import { isLoopbackHost } from "../space/develop/preview-rules.ts";
import type { CliLogin } from "../space/runtimes/login.ts";
import { sendJson } from "./api.ts";
import { type StepError, useFollowed } from "./cli-follow.ts";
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

const PATH = "/api/model/login";

export type SignInNow = {
  logins: CliLogin[];
  failed: StepError | null;
  /** `here` given: the other way than the one that runs, picked in it. */
  start: (kind: string, here?: boolean) => Promise<void>;
  code: (kind: string, code: string) => Promise<void>;
  cancel: (kind: string) => Promise<void>;
};

/** `onDone` runs once for each sign-in that was finished, with its kind. */
export function useCliSignIn(onDone: (kind: string) => void): SignInNow {
  const { steps, failed, set, ask } = useFollowed<CliLogin>(PATH, "logins", onDone);
  return {
    logins: steps,
    failed,
    start: (kind, here) =>
      ask(kind, async () => {
        const before = steps.find((l) => l.kind === kind) ?? null;
        const at = here ?? isLoopbackHost(location.hostname);
        set(kind, { kind: kind as CliLogin["kind"], state: "starting", here: at });
        const r = await sendJson<{ login: CliLogin }>("POST", PATH, { kind, here: at, ...(here !== undefined ? { instead: true } : {}) }).catch((e: Error) => {
          set(kind, before);
          throw e;
        });
        set(kind, r.login);
      }),
    code: (kind, code) => ask(kind, () => sendJson("POST", `${PATH}/code`, { kind, code }).then(() => set(kind, (l) => ({ ...l, problem: undefined })))),
    cancel: (kind) => ask(kind, () => sendJson("DELETE", PATH, { kind }).finally(() => set(kind, null))),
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

/** A request the Server took for nobody's: its own sign-in is off, and it takes changes only with the operator token, which no page has. */
export const isUnauthorized = (error: string) => error === "unauthorized";

/** Why a request did not go through, for the person: what to do where the page may not do it. */
export const refusedWords = (error: string, t: (key: Key) => string) => (isUnauthorized(error) ? t("manager.refused") : error);

/** What did not go through before a sign-in began: where the page may not, the command that does the same. */
export function SignInRefused({ failed }: { failed: StepError }) {
  const { t } = useLang();
  const command = SIGN_IN[failed.kind];
  if (!isUnauthorized(failed.error) || !command) return <p className="cli-signin err" role="alert">{refusedWords(failed.error, t)}</p>;
  return (
    <div className="cli-signin" role="alert">
      <b>{t("manager.refused")}</b>
      <small>{t("signin.byHand")} <code>{command}</code> <CopyButton text={command} label={t("signin.copy")} /></small>
    </div>
  );
}

/** What the person has to do now, under the row it was begun from. */
export default function CliSignIn({ now, login, there }: { now: SignInNow; login: CliLogin; /** The other computer it runs on, by name; "" at that one. */ there: string }) {
  const { t } = useLang();
  const [code, setCode] = useState("");
  const [opened, setOpened] = useState(false);
  const { kind } = login;
  const error = now.failed?.kind === kind ? refusedWords(now.failed.error, t) : "";
  const { state, here, url } = login;
  const command = SIGN_IN[kind]!;
  const problem = login.problem && t(PROBLEMS[login.problem], { said: login.said ?? "" });
  if (state === "failed")
    return (
      <div className="cli-signin" role="alert">
        <b>{t("signin.failed")}</b>
        <small>{problem}</small>
        <small>{t(there ? "signin.terminalThere" : "signin.terminal", { name: there })} <code>{command}</code> <CopyButton text={command} label={t("signin.copy")} /></small>
        <span className="cli-signin-acts">
          <button type="button" className="btn2" onClick={() => void now.start(kind, here)}>{t("signin.again")}</button>
          <button type="button" className="btn2" onClick={() => void now.cancel(kind)}>{t("signin.cancel")}</button>
        </span>
      </div>
    );
  const cancel = <button type="button" className="btn2" onClick={() => void now.cancel(kind)}>{t("signin.cancel")}</button>;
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
        {here && kind === "codex-cli" && <button type="button" className="btn2" onClick={() => void now.start(kind, false)}>{t("signin.withCode")}</button>}
        {cancel}
      </span>
      {takesCode && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void now.code(kind, code.trim()).then(() => setCode(""));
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
