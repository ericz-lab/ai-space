/**
 * `open_app(name)` (docs/livedesk.md#two-pointers): finds the app running, or launches it, without
 * bringing it forward, so the person keeps the app they work in and their keyboard focus. Never
 * Spotlight, never the Dock: those take the person's keyboard and pointer.
 *
 * The app it opened becomes the session's target app (`DeskTarget`): `computer` sends its input there by
 * pid unless told another app, and the model reads it with `ui_snapshot(app=...)` while it stays behind.
 */
import { AxError, Cancelled, type OpenedApp, type Tool, type ToolContext } from "../types.ts";
import { argResult, str } from "./args.ts";
import { isDenied, offLimits } from "./guard.ts";

/** The app the assistant works in, shared by the tools of one session. */
export type DeskTarget = { current?: { app: string; bundle?: string; pid: number } };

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
      target.current = { app: opened.app, ...(opened.bundle ? { bundle: opened.bundle } : {}), pid: opened.pid };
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
