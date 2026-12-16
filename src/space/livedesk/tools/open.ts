/**
 * `open_app(name)` (docs/livedesk.md#two-pointers): finds the app running, or launches it, without
 * bringing it forward, so the person keeps the app they work in and their keyboard focus. Never
 * Spotlight, never the Dock: those take the person's keyboard and pointer.
 *
 * The app it opened becomes the request's target app (`DeskTarget`): `computer` sends its input there by
 * pid unless told another app, and the model reads it with `ui_snapshot(app=...)` while it stays behind.
 */
import { type AppWindow, AxError, Cancelled, type DeskHost, type OpenedApp, type Tool, type ToolContext } from "../types.ts";
import { argResult, optStr, str } from "./args.ts";
import { isDenied, offLimits } from "./guard.ts";

/** An app input goes to; `window`, one of its windows the request is about (docs/livedesk.md#windows-as-targets). */
export type TargetApp = { app: string; bundle?: string; pid: number; window?: { id: number; title?: string } };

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
export function setTarget(target: DeskTarget, request: number | undefined, app: TargetApp, ctx?: Pick<ToolContext, "targetWindow">): void {
  // The same app named again keeps the window it was given, unless a window is named now.
  const keep = !app.window && target.request === request && target.current?.pid === app.pid ? target.current.window : undefined;
  const window = app.window ?? keep;
  const had = target.request === request ? target.current?.window : undefined;
  target.current = { app: app.app, ...(app.bundle ? { bundle: app.bundle } : {}), pid: app.pid, ...(window ? { window } : {}) };
  target.request = request;
  if (window?.id !== had?.id) ctx?.targetWindow?.(window ? { pid: app.pid, app: app.app, id: window.id, ...(window.title ? { title: window.title } : {}) } : undefined);
}

/** The app part of what `openApp` found (its `window` is a title, not a target window). */
const appOf = (o: OpenedApp): TargetApp => ({ app: o.app, ...(o.bundle ? { bundle: o.bundle } : {}), pid: o.pid });

/** A window title as the model may read it (the app's own title, cut). */
const titleWords = (w: AppWindow) => JSON.stringify((w.title ?? "(untitled)").slice(0, 80));

/**
 * The app's window whose title holds `want` (case ignored), the one most of which shows first, or the error
 * for the model, naming the app's windows (docs/livedesk.md#windows-as-targets).
 */
export async function findWindow(host: DeskHost, app: { app: string; pid: number }, want: string): Promise<AppWindow | string> {
  let ws: AppWindow[];
  try {
    ws = await host.appWindows(app.pid);
  } catch (e) {
    return `${app.app}'s windows could not be listed: ${e instanceof Error ? e.message : String(e)}`;
  }
  const w = want.trim().toLowerCase();
  const hits = ws.filter((x) => (x.title ?? "").toLowerCase().includes(w));
  const best = hits.sort((a, b) => Number(b.ax) - Number(a.ax) || b.shown - a.shown)[0];
  if (best) return best;
  const names = ws.slice(0, 12).map(titleWords).join(", ");
  return `${app.app} has no window whose title holds ${JSON.stringify(want.slice(0, 80))}${ws.length ? `; its windows: ${names}` : " (it has no window open)"}`;
}

/** Where a target window is, in a few words, and what that means for acting on it. */
export function windowFacts(w: AppWindow): { inFront: boolean; where: string } {
  if (w.minimized) return { inFront: false, where: "minimised in the Dock" };
  if (!w.onScreen) return { inFront: false, where: "on another desktop (Space)" };
  if (w.shown >= 0.98) return { inFront: true, where: "in front, all of it visible" };
  if (w.shown <= 0.02) return { inFront: false, where: "covered by other windows" };
  return { inFront: false, where: `partly covered (${Math.round(w.shown * 100)}% visible)` };
}

/** Said to the model about a target window not in front: how it is seen and acted on, and that it stays where it is. */
export const behindNote = (w: AppWindow) =>
  `the window ${titleWords(w)} is ${windowFacts(w).where}: it stays there. The pictures show that window alone (its own 0 to 1000 grid); computer click x y "name" presses there by accessibility, type goes into the field you clicked, scroll works where the app lets accessibility scroll; keys, a page's scroll and drags bring it forward by themselves for a moment where that is on (a brief front, put back after). Do not desk activate it unless the person asked to see it`;

export function openAppTool(denyApps: string[], target: DeskTarget): Tool {
  return {
    decl: {
      name: "open_app",
      description:
        'Open an app by its name (or bundle id), or find it when it is already running, WITHOUT bringing it in front of what the person is using: they keep their app and their keyboard. Then read it with ui_snapshot({"app": name}) and act on it with ui_act, or computer (which sends to it in the background). Never open apps through Spotlight or the Dock. With window, one of its windows by its title is the target: it is seen and acted on where it is, not brought forward. A sharp screenshot follows. Example: open_app({"name":"TextEdit"})',
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "The app's name as the Finder shows it (TextEdit, Safari) or its bundle id." },
          window: { type: "string", description: "Part of the title of one of its windows, when the task names a window (\"the Chrome window titled Inbox\"): that window becomes the target, also while it is covered or on another desktop." },
        },
        required: ["name"],
      },
    },
    scheduling: "when_idle",
    lane: "serial",
    // Launching an app is a change, but not the one a task asks for; one found running is a read (ctx.effect).
    effect: "opened",
    async run(args, ctx: ToolContext) {
      let name: string;
      let wantWindow: string | undefined;
      try {
        name = str(args, "name", 200).trim();
        wantWindow = optStr(args, "window", 200)?.trim() || undefined;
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
      if (wantWindow) {
        const w = await findWindow(ctx.host, opened, wantWindow);
        if (typeof w === "string") {
          setTarget(target, ctx.request, appOf(opened), ctx);
          return { ok: false, code: "NOT_FOUND", error: w, next: "give part of a title from that list, or ask the person which window they mean" };
        }
        setTarget(target, ctx.request, { ...appOf(opened), window: { id: w.id, ...(w.title ? { title: w.title } : {}) } }, ctx);
        if (!ctx.signal.aborted) ctx.wantScreenshot();
        const f = windowFacts(w);
        ctx.log(`open_app: ${opened.app} window ${w.id} (${f.where}${w.ax ? "" : ", not in its accessibility tree"})`);
        return {
          ok: true,
          app: opened.app,
          window: { title: w.title ?? "(untitled)", inFront: f.inFront, where: f.where },
          ...(w.ax ? {} : { warning: "accessibility does not list this window (another desktop, or the app's tree is off): it can be seen, not acted on, until it is on this desktop" }),
          next: f.inFront ? `the window is in front: act on it with computer (its grid is the window's, as the pictures show it)` : behindNote(w),
        };
      }
      setTarget(target, ctx.request, appOf(opened), ctx);
      if (!ctx.signal.aborted) ctx.wantScreenshot();
      ctx.log(`open_app: ${opened.app} (pid ${opened.pid}${opened.launched ? ", launched" : ""}, ${opened.windows} windows, ${opened.onScreen ?? opened.windows} on screen)`);
      const onScreen = opened.onScreen ?? opened.windows;
      // Windows on another desktop (Space), minimised or of a hidden app are not on this screen: no input reaches them (2026-12-16, Chrome said "0 windows").
      const next = opened.hidden
        ? `the app is hidden: its ${opened.windows} window${opened.windows === 1 ? "" : "s"} show only after desk with action "unhide" (or "activate") and app "${opened.app}"`
        : opened.windows > 0 && onScreen === 0
          ? `its ${opened.windows} window${opened.windows === 1 ? " is" : "s are"} on another desktop (Space) or minimised, none on this screen: when the task names a window, call open_app again with window (part of its title) and act on it where it is; desk activate only when the person asked to see it`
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
