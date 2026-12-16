/**
 * `open_app(name)` (docs/livedesk.md#two-pointers): finds the app running, or launches it, without
 * bringing it forward, so the person keeps the app they work in and their keyboard focus. Never
 * Spotlight, never the Dock: those take the person's keyboard and pointer.
 *
 * The app it opened becomes the request's target app (`DeskTarget`): `computer` sends its input there by
 * pid unless told another app, and the model reads it with `ui_snapshot(app=...)` while it stays behind.
 */
import { AxError, Cancelled, type OpenedApp, type Tool, type ToolContext } from "../types.ts";
import { argResult, str } from "./args.ts";
import { isDenied, offLimits } from "./guard.ts";

/** An app input goes to. */
export type TargetApp = { app: string; bundle?: string; pid: number };

/**
 * The request's target (docs/livedesk.md#two-pointers): the app the person's current request named, or that
 * was opened or brought forward for it (`open_app`, `desk activate`, `ui_snapshot` or `computer` with an
 * app). `computer` and `ui_snapshot` without an app go there, never silently to whatever is in front (on
 * 2026-12-16 a scroll with no app went to the person's own app). Shared by the tools of one session, kept
 * for one request (`ToolContext.request`): the next instruction of the person starts with none.
 */
export type DeskTarget = { current?: TargetApp; request?: number };

/** The target of this run's request; one set in an earlier request is dropped. */
export function targetOf(target: DeskTarget, request: number | undefined): TargetApp | undefined {
  if (target.request !== request) {
    target.current = undefined;
    target.request = request;
  }
  return target.current;
}

/** This app is the target of this run's request from now on. */
export function setTarget(target: DeskTarget, request: number | undefined, app: TargetApp): void {
  target.current = { app: app.app, ...(app.bundle ? { bundle: app.bundle } : {}), pid: app.pid };
  target.request = request;
}

export function openAppTool(denyApps: string[], target: DeskTarget): Tool {
  return {
    decl: {
      name: "open_app",
      description:
        'Open an app by its name (or bundle id), or find it when it is already running, WITHOUT bringing it in front of what the person is using: they keep their app and their keyboard. Then read it with ui_snapshot({"app": name}) and act on it with ui_act, or computer (which sends to it in the background). Never open apps through Spotlight or the Dock. A sharp screenshot follows. Example: open_app({"name":"TextEdit"})',
      parameters: {
        type: "object",
        properties: { name: { type: "string", description: "The app's name as the Finder shows it (TextEdit, Safari) or its bundle id." } },
        required: ["name"],
      },
    },
    scheduling: "when_idle",
    lane: "serial",
    // Launching an app is a change, but not the one a task asks for; one found running is a read (ctx.effect).
    effect: "opened",
    async run(args, ctx: ToolContext) {
      let name: string;
      try {
        name = str(args, "name", 200).trim();
      } catch (e) {
        return argResult(e);
      }
      if (isDenied({ app: name }, denyApps)) return { ok: false, error: offLimits(name) };
      if (ctx.signal.aborted) throw new Cancelled();
      ctx.inputMode?.("background");
      const label = `open ${name.slice(0, 40)}`;
      ctx.show({ phase: "start", kind: "element", label });
      let opened: OpenedApp;
      try {
        opened = await ctx.host.openApp(name);
      } catch (e) {
        ctx.show({ phase: "failed", kind: "element", label });
        if (e instanceof Cancelled) throw e;
        const code = e instanceof AxError ? e.code : "FAILED";
        const next = code === "NOT_FOUND" ? "check the app's name (as the Finder shows it), or ask the person which app they mean" : "ask the person to open it";
        return { ok: false, code, error: e instanceof Error ? e.message : String(e), next };
      }
      ctx.show({ phase: "done", kind: "element", label });
      // A name that is not on the list can still be a listed app's (a bundle id, another language's name).
      if (isDenied(opened, denyApps)) return { ok: false, error: offLimits(opened.app) };
      // Found running: nothing was launched and nothing changed.
      if (!opened.launched) ctx.effect?.("none");
      setTarget(target, ctx.request, opened);
      if (!ctx.signal.aborted) ctx.wantScreenshot();
      ctx.log(`open_app: ${opened.app} (pid ${opened.pid}${opened.launched ? ", launched" : ""}, ${opened.windows} windows, ${opened.onScreen ?? opened.windows} on screen)`);
      const onScreen = opened.onScreen ?? opened.windows;
      // Windows on another desktop (Space), minimised or of a hidden app are not on this screen: no input reaches them (2026-12-16, Chrome said "0 windows").
      const next = opened.hidden
        ? `the app is hidden: its ${opened.windows} window${opened.windows === 1 ? "" : "s"} show only after desk with action "unhide" (or "activate") and app "${opened.app}"`
        : opened.windows > 0 && onScreen === 0
          ? `its ${opened.windows} window${opened.windows === 1 ? " is" : "s are"} on another desktop (Space) or minimised, none on this screen: use desk with action "activate" and app "${opened.app}" first, then look at the screenshot`
          : opened.windows > 0
            ? `call ui_snapshot with app "${opened.app}" and look at what it shows (a document, a dialog, an open panel) before the next step`
            : `it has no window open: call ui_snapshot with app "${opened.app}", then read its menus with root=<the menubar's ref> (File > New, for example)`;
      return {
        ok: true,
        app: opened.app,
        launched: opened.launched,
        windows: opened.windows,
        ...(opened.onScreen !== undefined && opened.onScreen !== opened.windows ? { onScreen: opened.onScreen } : {}),
        ...(opened.hidden ? { hidden: true } : {}),
        ...(opened.window ? { window: opened.window } : {}),
        background: "it stays behind the person's app; input for it goes to it alone",
        next,
      };
    },
  };
}
