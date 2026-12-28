/**
 * What the first launch's page shows for each state (src/renderer/shell/Welcome.tsx draws it). Pure,
 * so the words and actions of every state are tested without a window. Only `start` may install.
 */
import type { Key } from "./i18n.ts";
import type { FirstLaunchView } from "./state.ts";

export type WelcomeScreen =
  /** Something is under way: one line of what, and the bar's value while it installs. */
  | { kind: "busy"; say: Key; value?: number }
  /** The one button, and what a click on it does here. */
  | { kind: "start"; note: Key }
  /** Nothing the button could do: why, and what the person can. */
  | { kind: "blocked"; title: Key; body: Key; path?: string; act: "again" | "remote" }
  | { kind: "failed"; title: Key; code?: number; tail: string[]; act: "tryAgain" | "localRestart" };

const FAILED: Record<Extract<FirstLaunchView, { phase: "failed" }>["reason"], Key> = { payload: "installPayload", failed: "installFailed", silent: "installSilent", start: "installStartFailed", hangs: "ownSilentTitle" };

export function welcomeScreen(fl: FirstLaunchView): WelcomeScreen {
  switch (fl.phase) {
    case "looking":
      return { kind: "busy", say: "lookingLocal" };
    case "connecting":
      return { kind: "busy", say: fl.starting ? "startingLocal" : "connectingLocal" };
    case "installing":
      return { kind: "busy", say: fl.starting ? "startingLocal" : "installTitle", value: fl.progress };
    case "failed":
      return { kind: "failed", title: FAILED[fl.reason], ...(fl.code !== undefined ? { code: fl.code } : {}), tail: fl.tail, act: fl.reason === "hangs" ? "localRestart" : "tryAgain" };
    case "choose": {
      if (fl.found) return { kind: "start", note: "startConnects" };
      if (fl.local === "managed") return { kind: "start", note: fl.silent ? "startRestarts" : "startStarts" };
      const path = fl.detail ? { path: fl.detail } : {};
      if (fl.local === "source") return { kind: "blocked", title: "hereAlreadyTitle", body: "hereSourceBody", ...path, act: "again" };
      if (fl.local === "unknown") return { kind: "blocked", title: "hereUnknownTitle", body: "hereUnknownBody", ...path, act: "again" };
      return fl.bundled === false ? { kind: "blocked", title: "hereNoneTitle", body: "hereNoneBody", act: "remote" } : { kind: "start", note: "startInstalls" };
    }
  }
}
