import { describe, expect, test } from "bun:test";
import { t } from "./i18n.ts";
import type { FirstLaunchView } from "./state.ts";
import { welcomeScreen } from "./welcome.ts";

const choose = (v: Partial<Extract<FirstLaunchView, { phase: "choose" }>>): FirstLaunchView => ({ phase: "choose", found: false, local: "none", bundled: true, ...v });

describe("the first launch's page", () => {
  test("no Space here: one button, which says that it installs and that it goes on in the background", () => {
    const s = welcomeScreen(choose({}));
    expect(s).toEqual({ kind: "start", note: "startInstalls" });
    expect(t("zh", "getStarted")).toBe("开始使用");
    expect(t("zh", "startInstalls")).toBe("会在这台电脑上装好 AI Space。它在后台运行，关掉窗口后定时任务照常进行。");
    expect(t("zh", "welcomeRemoteLink")).toBe("已经在别的电脑上用 AI Space？连接过去");
  });
  test("one that is here (after its connection was removed): the button says it opens or starts it, not that it installs", () => {
    expect(welcomeScreen(choose({ found: true, local: "foreign" }))).toEqual({ kind: "start", note: "startConnects" });
    expect(welcomeScreen(choose({ found: true, local: "source" }))).toEqual({ kind: "start", note: "startConnects" });
    expect(welcomeScreen(choose({ local: "managed" }))).toEqual({ kind: "start", note: "startStarts" });
  });
  test("a Server that is not the client's, stopped: why, where, and Check Again, never an install", () => {
    expect(welcomeScreen(choose({ local: "source", detail: "/x/core" }))).toEqual({ kind: "blocked", title: "hereAlreadyTitle", body: "hereSourceBody", path: "/x/core", act: "again" });
    expect(welcomeScreen(choose({ local: "unknown" }))).toEqual({ kind: "blocked", title: "hereUnknownTitle", body: "hereUnknownBody", act: "again" });
  });
  test("nothing here and nothing to install: another computer's Space is the button", () => {
    expect(welcomeScreen(choose({ bundled: false }))).toMatchObject({ kind: "blocked", act: "remote" });
  });
  test("under way: what happens, and the bar's value only while it installs", () => {
    expect(welcomeScreen({ phase: "looking" })).toEqual({ kind: "busy", say: "lookingLocal" });
    expect(welcomeScreen({ phase: "connecting" })).toEqual({ kind: "busy", say: "connectingLocal" });
    expect(welcomeScreen({ phase: "connecting", starting: true })).toEqual({ kind: "busy", say: "startingLocal" });
    expect(welcomeScreen({ phase: "installing", progress: 0.4, starting: false })).toEqual({ kind: "busy", say: "installTitle", value: 0.4 });
    expect(welcomeScreen({ phase: "installing", progress: 0.9, starting: true })).toEqual({ kind: "busy", say: "startingLocal", value: 0.9 });
  });
  test("a failure keeps its reason, code and last lines", () => {
    expect(welcomeScreen({ phase: "failed", reason: "failed", code: 3, tail: ["x"] })).toEqual({ kind: "failed", title: "installFailed", code: 3, tail: ["x"], act: "tryAgain" });
    expect(welcomeScreen({ phase: "failed", reason: "start", tail: [] })).toEqual({ kind: "failed", title: "installStartFailed", tail: [], act: "tryAgain" });
  });
  test("the client's own Server that runs and does not answer is said to be that, and restarted, not started", () => {
    expect(welcomeScreen(choose({ local: "managed", silent: true }))).toEqual({ kind: "start", note: "startRestarts" });
    expect(welcomeScreen({ phase: "failed", reason: "hangs", tail: [] })).toEqual({ kind: "failed", title: "ownSilentTitle", tail: [], act: "localRestart" });
  });
});
