import type { CliInstall as Install } from "../space/runtimes/install.ts";
import { sendJson } from "./api.ts";
import { type StepError, useFollowed } from "./cli-follow.ts";
import { useLang } from "./i18n.ts";
import type { Key } from "./messages.ts";
import { Spinner } from "./States.tsx";

/**
 * Installing an agent CLI from the page (docs/runtimes.md#installing): the start page's card and Settings →
 * Models. Pressing the button is what starts it; the Server runs the vendor's own installer on its machine.
 */

/** The CLIs it works for: their name, and their maker's page for doing it by hand. */
export const INSTALL: Record<string, { name: string; page: string }> = {
  "claude-code": { name: "Claude Code", page: "https://code.claude.com/docs/en/setup" },
  "codex-cli": { name: "Codex", page: "https://developers.openai.com/codex/cli" },
};

const PATH = "/api/model/install";

export type InstallNow = { installs: Install[]; failed: StepError | null; start: (kind: string) => Promise<void>; cancel: (kind: string) => Promise<void> };

/** `onDone` runs once for each install that ended well, with its kind. */
export function useCliInstall(onDone: (kind: string) => void): InstallNow {
  const { steps, failed, set, ask } = useFollowed<Install>(PATH, "installs", onDone);
  return {
    installs: steps,
    failed,
    start: (kind) => ask(kind, async () => set(kind, (await sendJson<{ install: Install }>("POST", PATH, { kind })).install)),
    cancel: (kind) => ask(kind, () => sendJson("DELETE", PATH, { kind }).finally(() => set(kind, null))),
  };
}

const PROBLEMS: Record<NonNullable<Install["problem"]>, Key> = {
  network: "install.network",
  region: "install.region",
  disk: "install.disk",
  permission: "install.permission",
  damaged: "install.damaged",
  "needs-curl": "install.needsCurl",
  memory: "install.memory",
  unsupported: "install.unsupported",
  timeout: "install.timeout",
  other: "signin.other",
};

/** How it goes, under the row it was begun from. */
export default function CliInstall({ now, install }: { now: InstallNow; install: Install }) {
  const { t } = useLang();
  const { name, page } = INSTALL[install.kind]!;
  const cancel = <button type="button" className="btn2" onClick={() => void now.cancel(install.kind)}>{t("signin.cancel")}</button>;
  if (install.state === "failed")
    return (
      <div className="cli-signin" role="alert">
        <b>{t("install.failed", { name })}</b>
        <small>{t(PROBLEMS[install.problem ?? "other"], { said: install.said ?? "" })}</small>
        <span className="cli-signin-acts">
          <button type="button" className="btn2" onClick={() => void now.start(install.kind)}>{t("signin.again")}</button>
          <a className="btn2" href={page} target="_blank" rel="noreferrer">{t("install.byHand")}</a>
          {cancel}
        </span>
      </div>
    );
  return (
    <div className="cli-signin">
      <b role="status"><Spinner size="sm" /> {t(install.state === "checking" ? "install.checking" : install.state === "installing" ? "install.installing" : "install.downloading", { name })}</b>
      <small>{t("install.what")}</small>
      {install.state !== "checking" && <span className="cli-signin-acts">{cancel}</span>}
    </div>
  );
}
