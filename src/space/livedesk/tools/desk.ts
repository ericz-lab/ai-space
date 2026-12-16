/**
 * `desk(action, app?)` (docs/livedesk.md#two-pointers, "by request"): system-level actions on what is in
 * front, which the person asked for in so many words ("go to the desktop", "switch to Safari", "hide
 * this window"). They are not input for one app, so `computer` in the background cannot do them (a
 * global shortcut posted to one app's pid does nothing, and the first real session's model then made up
 * a reason); each is one system API in the desktop helper (types.ts `DESK_ACTIONS`), never a keystroke,
 * never the person's pointer.
 *
 * Changing what the person sees is what they asked for, so these run without SPACE_LIVEDESK_FOREGROUND;
 * the tool's description says to call it only on such a request. The deny list applies to the app
 * named (or the app in front when none is); `close_window` and `quit` ask the person first, here, so they
 * never run on the model's word alone.
 */
import { AxError, Cancelled, DESK_ACTIONS, DESK_PLACES, type DeskDone, type DeskOp, type DeskPlace, type Tool, type ToolContext } from "../types.ts";
import { argResult, optStr, str } from "./args.ts";
import { isDenied, NO_GUESS, offLimits } from "./guard.ts";
import { type DeskTarget, findWindow, setTarget, targetOf } from "./open.ts";

/**
 * Words of a task that asks to show or switch to something (English and Chinese): only then may the
 * Operator bring an app or a window forward (docs/livedesk.md#windows-as-targets).
 */
const ASKS_TO_SHOW = /\b(show|switch|bring|front|activate|open up|focus on|go to)\b|切换|显示|打开.*窗口|前台|调出|切到/i;

/** Actions on one window, which may name it (docs/livedesk.md#windows-as-targets). */
const WINDOW_ACTIONS: ReadonlySet<DeskOp> = new Set(["activate", "minimize", "unminimize", "fullscreen", "exit_fullscreen", "place", "close_window"]);

/** Actions that need an app named: there is no "the app in front" to bring to the front. */
const NEEDS_APP: ReadonlySet<DeskOp> = new Set(["activate", "unhide"]);
/** Actions that may lose the person's work: asked first. */
const ASKS: ReadonlySet<DeskOp> = new Set(["close_window", "quit"]);

const DESCRIPTION = `System-level actions on what the person sees, done by the system itself (no keystrokes, the person's pointer untouched). Call it ONLY when the person asked for exactly this ("go to the desktop", "switch to Safari", "hide this window", "put it on the left half"); never as a step of another task.
Actions: show_desktop (hide every app's windows but the Finder's) | activate (bring app to the front, opening it if needed) | hide | unhide | minimize (the app's front window) | unminimize | fullscreen | exit_fullscreen | place (the app's front window, place: left, right, top, bottom, maximize, center) | close_window (asks the person first) | quit (asks the person first).
app: the app's name or bundle id; default the app in front (activate and unhide need it). window: part of the title of one of its windows, for activate (that window raised and brought to the front, from another desktop too), minimize, unminimize, fullscreen, exit_fullscreen, place and close_window; default the request's target window when the app is its app. A target window not in front is acted on where it is: never activate it unless the person asked to see it. A sharp screenshot follows. Example: desk({"action":"activate","app":"Safari"})`;

/** What the model should do after each failure: say what the result says, never another reason. */
function advice(code: string): string {
  switch (code) {
    case "NOT_FOUND":
      return "check the app's name (as the Finder shows it), or ask the person which app or window they mean";
    case "NO_PERMISSION":
      return "the desktop helper has no Accessibility grant, which this window action needs: tell the person that plainly, and that they can do it themself";
    case "UNSUPPORTED":
      return `this machine cannot do it: tell the person plainly that it is not supported here, and that they can do it themself. ${NO_GUESS}`;
    default:
      return `tell the person in one sentence what the result says, and that they can do it themself. ${NO_GUESS}`;
  }
}

function failure(e: unknown) {
  if (e instanceof Cancelled) throw e;
  const code = e instanceof AxError ? e.code : "FAILED";
  return { ok: false, code, error: e instanceof Error ? e.message : String(e), next: advice(code) };
}

/** The question asked before closing or quitting, when the model gave none in the person's language. */
const question = (action: DeskOp, app: string) => (action === "quit" ? `Quit ${app}? Unsaved work may be lost.` : `Close ${app}'s front window?`);

export function deskTool(denyApps: string[], target: DeskTarget = {}): Tool {
  return {
    decl: {
      name: "desk",
      description: DESCRIPTION,
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: DESK_ACTIONS },
          app: { type: "string", description: "The app (its name or bundle id); default the app in front." },
          window: { type: "string", description: "Part of the title of the app's window the action is for (default its front window, or the request's target window)." },
          place: { type: "string", enum: DESK_PLACES, description: "For place: where the window goes on its screen." },
          question: { type: "string", description: "For close_window and quit: the question asked of the person first, in their language." },
        },
        required: ["action"],
      },
    },
    scheduling: "when_idle",
    lane: "serial",
    // An action that found things already so says `none` (ctx.effect).
    effect: "screen",
    async run(args, ctx: ToolContext) {
      let action: DeskOp;
      let named: string | undefined;
      let place: DeskPlace | undefined;
      let asked: string | undefined;
      let wantWindow: string | undefined;
      try {
        const a = str(args, "action", 40);
        const found = DESK_ACTIONS.find((x) => x === a);
        if (!found) return { ok: false, error: `"action" must be one of ${DESK_ACTIONS.join(", ")}` };
        action = found;
        named = optStr(args, "app", 200)?.trim() || undefined;
        const p = optStr(args, "place", 20);
        if (p !== undefined) {
          place = DESK_PLACES.find((x) => x === p);
          if (!place) return { ok: false, error: `"place" must be one of ${DESK_PLACES.join(", ")}` };
        }
        asked = optStr(args, "question", 300);
        wantWindow = optStr(args, "window", 200)?.trim() || undefined;
      } catch (e) {
        return argResult(e);
      }
      if (action === "place" && !place) return { ok: false, error: `place needs "place": one of ${DESK_PLACES.join(", ")}` };
      if (NEEDS_APP.has(action) && !named) return { ok: false, error: `${action} needs "app": which app?` };
      // The Operator never brings something forward on its own initiative: the person keeps what is in front.
      if (action === "activate" && ctx.operatorTask !== undefined && !ASKS_TO_SHOW.test(ctx.operatorTask))
        return {
          ok: false,
          code: "DECLINED",
          error: "not done: the task does not ask to show or switch to anything, and bringing an app or a window forward would take the person's screen. Act on the window where it is (open_app with window, then computer), or finish with needs_person saying the step needs it in front",
        };
      if (!ctx.host.deskActions.includes(action))
        return { ok: false, code: "UNSUPPORTED", error: `${action} cannot be done on this machine (its desktop helper does not offer it)`, next: advice("UNSUPPORTED") };

      // The app it is for: the one named, else the one in front (by its bundle id when it has one, so the helper finds that very app).
      let app: string | undefined;
      let shown: string | undefined;
      if (action !== "show_desktop") {
        if (named) {
          if (isDenied({ app: named }, denyApps)) return { ok: false, error: offLimits(named) };
          app = shown = named;
        } else {
          try {
            const f = await ctx.host.frontmostApp();
            if (isDenied(f, denyApps)) return { ok: false, error: offLimits(f.app) };
            app = f.bundle ?? f.app;
            shown = f.app;
          } catch (e) {
            return { ok: false, code: "FAILED", error: `the system could not tell which app is in front (${e instanceof Error ? e.message : String(e)}), so nothing was done`, next: 'name the app (app: "Safari"), or ask the person which one they mean' };
          }
        }
      }
      if (ctx.signal.aborted) throw new Cancelled();

      // The window it is for: the one named, else the request's target window when the action is on that window's app.
      let window: { id: number; title?: string; pid: number } | undefined;
      if (WINDOW_ACTIONS.has(action) && app) {
        const cur = targetOf(target, ctx.request);
        const isCur = !!cur && (app.toLowerCase() === cur.app.toLowerCase() || app.toLowerCase() === cur.bundle?.toLowerCase());
        if (wantWindow) {
          let owner = isCur && cur ? { app: cur.app, pid: cur.pid } : undefined;
          if (!owner) {
            const o = await ctx.host.openApp(app).catch(() => undefined);
            if (o) owner = { app: o.app, pid: o.pid };
          }
          if (!owner) return { ok: false, code: "NOT_FOUND", error: `${shown ?? app} could not be found`, next: advice("NOT_FOUND") };
          const w = await findWindow(ctx.host, owner, wantWindow);
          if (typeof w === "string") return { ok: false, code: "NOT_FOUND", error: w, next: advice("NOT_FOUND") };
          window = { id: w.id, pid: owner.pid, ...(w.title ? { title: w.title } : {}) };
        } else if (isCur && cur?.window) window = { ...cur.window, pid: cur.pid };
      }

      if (ASKS.has(action)) {
        const yes = await ctx.confirm(asked ?? question(action, shown ?? "the app"));
        if (ctx.signal.aborted) throw new Cancelled();
        if (!yes) return { ok: false, code: "DECLINED", error: `the person did not say yes, so nothing was ${action === "quit" ? "quit" : "closed"}`, next: "leave it; say so in a few words only if they ask" };
      }

      // Not the person's pointer or keyboard: their own input does not pause it.
      ctx.inputMode?.("background");
      const label = shown ? `${action} ${shown.slice(0, 40)}${window?.title ? ` ${JSON.stringify(window.title.slice(0, 30))}` : ""}` : action;
      ctx.show({ phase: "start", kind: "element", label });
      let done: DeskDone;
      try {
        done = await ctx.host.desk(action, { ...(app ? { app } : {}), ...(place ? { place } : {}), ...(window ? { window: window.id } : {}) });
      } catch (e) {
        ctx.show({ phase: e instanceof Cancelled ? "cancelled" : "failed", kind: "element", label });
        return failure(e);
      } finally {
        if (!ctx.signal.aborted) ctx.wantScreenshot();
      }
      ctx.show({ phase: "done", kind: "element", label });
      // The app brought forward is what this request is about: computer and ui_snapshot without an app go there.
      if (action === "activate" && done.pid && done.app && !isDenied({ app: done.app, ...(done.bundle ? { bundle: done.bundle } : {}) }, denyApps))
        setTarget(target, ctx.request, { app: done.app, pid: done.pid, ...(done.bundle ? { bundle: done.bundle } : {}), ...(window && window.pid === done.pid ? { window: { id: window.id, ...(window.title ? { title: window.title } : {}) } } : {}) }, ctx);
      if (!done.changed) ctx.effect?.("none");
      ctx.log(`desk: ${action}${done.app ? ` ${done.app}` : ""}${done.changed ? "" : " (already so)"}`);
      return {
        ok: true,
        action,
        ...(done.app ? { app: done.app } : {}),
        ...(window?.title ? { window: window.title } : {}),
        changed: done.changed,
        ...(done.hidden ? { hidden: done.hidden } : {}),
        ...(done.detail ? { detail: done.detail } : {}),
        check: done.changed
          ? `done by the system. Look at the screenshot that follows before you say so${done.hidden?.length ? `; desk unhide with one of these apps brings it back` : ""}`
          : action === "activate"
            ? "it was already in front (checked on the screen: one of its windows is the front one). Look at the screenshot that follows"
            : "it was already so: nothing changed. Say that in a few words",
      };
    },
  };
}
