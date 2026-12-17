/**
 * `ui_snapshot` and `ui_act` (docs/livedesk.md#the-accessibility-tree): exact targets from the
 * accessibility tree, acted on without moving the pointer.
 *
 * The snapshot goes to the model as indented text, one node a line, which costs far fewer tokens than
 * the JSON tree. The two tools share the nodes of the last four snapshots (the host keeps as many), so
 * `ui_act` can show the element's box on the overlay and refuse to type into a password field.
 *
 * A Chromium or Electron app's snapshot is the cheap one (`WEB_MAX_NODES`): only what of the page is on
 * screen, only what can be acted on, cut with `complete: false` past it; in a browser the screenshot and
 * `computer click x y "name"` are the faster road. A press (or showMenu) on a page's element is a click at
 * its centre by the click ladder (docs/livedesk.md#the-click-ladder), as a person's click is, not
 * `AXPress`: Chromium answers that with a click event alone, which a page that listens for pointer or
 * mouse events misses. Where the ladder cannot click (the element is covered, the later rungs off) the
 * press goes by accessibility after all, and the result says which.
 */
import { AX_ACTIONS, type AxActed, AxError, type AxAction, type AxErrorCode, type AxNode, type AxSnapshot, Cancelled, type Tool, type ToolContext } from "../types.ts";
import { argResult, optStr, str } from "./args.ts";
import { deliver, isChromium, isChromiumName, type Ladder, landsOn } from "./computer.ts";
import { checkFront, isDenied, isSecureRole, NO_GUESS, offLimits, secureRefusal } from "./guard.ts";
import { type DeskTarget, findWindow, setTarget, targetOf } from "./open.ts";

const ACTIONS: readonly AxAction[] = AX_ACTIONS;
const KEEP = 4;
/** A Chromium or Electron app's snapshot: at most this many nodes (its page's part on screen, interactive only). */
export const WEB_MAX_NODES = 150;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const q = (s: string) => JSON.stringify(clip(s.replace(/\s+/g, " ").trim(), 80));

/** `AXButton` → `button`; AT-SPI roles (`push button`) as they are. */
const role = (r: string) => (r.startsWith("AX") && r.length > 2 ? r.charAt(2).toLowerCase() + r.slice(3) : r);

/** One node: `button "Save" @s3:e7 [press] = "value" (focused, disabled)`. */
function nodeLine(n: AxNode): string {
  let s = role(n.role);
  if (n.name) s += ` ${q(n.name)}`;
  if (n.ref) s += ` ${n.ref}`;
  if (n.actions?.length) s += ` [${n.actions.join(",")}]`;
  // A password field's value is never shown, also when a host would hand it out.
  if (n.value && !isSecureRole(n.role)) s += ` = ${q(n.value)}`;
  const state = [n.focused ? "focused" : "", n.enabled === false ? "disabled" : ""].filter(Boolean);
  if (state.length) s += ` (${state.join(", ")})`;
  return s;
}

/** The snapshot as the model reads it. */
export function snapshotText(snap: AxSnapshot): string {
  const head = [`app ${q(snap.app)}`, snap.window ? `window ${q(snap.window)}` : "", `snapshot ${snap.id}, ${snap.refCount} refs`].filter(Boolean).join(", ");
  const lines = [head];
  const walk = (n: AxNode, depth: number) => {
    lines.push(`${"  ".repeat(depth)}${nodeLine(n)}`);
    for (const c of n.children ?? []) walk(c, depth + 1);
  };
  walk(snap.tree, 0);
  // A container whose children were cut carries a ref with no [..] actions: it is only for root.
  if (!snap.complete) lines.push("(cut: complete: false. A ref with no [actions] marks a part whose children were left out: call ui_snapshot with root=<ref> of the part you need.)");
  return lines.join("\n");
}

/** What the model should do after each accessibility failure. */
export function axAdvice(code: AxErrorCode, action: string): string {
  switch (code) {
    case "STALE_REF":
      return "that ref is from an old snapshot or the element changed: call ui_snapshot again and use a ref from the new one";
    case "NOT_FOUND":
      return "no such element or app: call ui_snapshot again, or look at a screenshot";
    case "UNSUPPORTED":
      return `the element does not support ${action}: use an action from its [..] list, or computer at its position. ${NO_GUESS}`;
    case "NO_PERMISSION":
      return "the desktop helper has no Accessibility grant, so the accessibility tree cannot be used: use screenshot and computer instead, and tell the person if they ask";
    case "TIMEOUT":
      return `the app did not answer in time (the action may still have happened): take a screenshot to see the state, then try computer. ${NO_GUESS}`;
    case "FAILED":
      return `the action did not go through: take a screenshot to see the state, then try computer. ${NO_GUESS}`;
    // The click ladder's codes; no ui_act answers them, but every code has its advice.
    case "BUSY":
      return `the person is using the pointer right now: wait a moment, then try again. ${NO_GUESS}`;
    case "COVERED":
      return `the app's window is not on top there: name the window (ui_snapshot with window, part of its title) and act on its tree where it is; bring it forward with desk activate only when the person asked to see it. ${NO_GUESS}`;
  }
}

function axFailure(e: unknown, action: string) {
  if (e instanceof Cancelled) throw e;
  if (e instanceof AxError) return { ok: false, code: e.code, error: e.message, next: axAdvice(e.code, action) };
  return { ok: false, code: "FAILED", error: e instanceof Error ? e.message : String(e), next: axAdvice("FAILED", action) };
}

/** Actions that change no content: the keyboard focus, the view, a window's order (docs/livedesk.md#the-claim-check). */
const NO_CHANGE: ReadonlySet<AxAction> = new Set(["focus", "scrollTo", "raise"]);

/** Said in every snapshot's result: the model in the run of 2026-12-16 took a document that looked right for its own work. */
export const READ_ONLY = "this is a read: nothing was changed. Content already there (a document, a line that looks like what was asked) is not your work";

/** What an `ok` element action tells the model, so it has less to assume (the evidence is the read-back and the screenshot). */
export function actedResult(action: AxAction, value: string | undefined, acted: AxActed | void, web = false): Record<string, unknown> {
  if (action === "setValue") {
    const back = acted?.readBack;
    if (!back) return { ok: true, check: "the value could not be read back: look at the sharp screenshot that follows before you say it took" };
    const asked = value?.length ?? 0;
    // Measured 2026-12-16: Chrome takes the value and fires the page's input event, but its tree reads back the old value for a moment.
    if (web && !back.equals) return { ok: true, readBack: back, check: `a page's field reads back late (the tree still held ${back.length} characters): look at the screenshot for the ${asked} you set before you say it is done` };
    return back.equals
      ? { ok: true, readBack: back, check: `read back: the element now holds exactly the text you set (${back.length} characters)` }
      : { ok: true, readBack: back, check: `read back: the element now holds ${back.length} characters, not exactly the ${asked} you set. Look at the screenshot; do not say it is done before it shows the text` };
  }
  if (action === "press") return { ok: true, check: "the press was delivered; what it did shows on the sharp screenshot that follows: look before you say anything is done" };
  if (NO_CHANGE.has(action)) return { ok: true, changed: `nothing in the content: ${action} only moves the focus, the view or a window` };
  return { ok: true };
}

const notAvailable = { ok: false, code: "UNSUPPORTED", error: "the accessibility tree is not available here", next: "use screenshot and computer instead" };

/** Both tools, sharing the nodes of the last snapshots. */
export function uiTools(denyApps: string[], o: { ladder?: Partial<Ladder>; target?: DeskTarget } = {}): { snapshot: Tool; act: Tool } {
  const ladder: Ladder = { private: o.ladder?.private !== false, borrow: o.ladder?.borrow !== false };
  const target = o.target ?? {};
  /** Per snapshot: its app (and process) and its refs' nodes. */
  const snaps = new Map<string, { app: string; pid?: number; refs: Map<string, AxNode> }>();

  const remember = (snap: AxSnapshot) => {
    const refs = new Map<string, AxNode>();
    const walk = (n: AxNode) => {
      if (n.ref) refs.set(n.ref, n);
      for (const c of n.children ?? []) walk(c);
    };
    walk(snap.tree);
    snaps.delete(snap.id);
    snaps.set(snap.id, { app: snap.app, ...(snap.pid ? { pid: snap.pid } : {}), refs });
    while (snaps.size > KEEP) snaps.delete(snaps.keys().next().value as string);
  };
  const lookup = (ref: string): { app: string; pid?: number; node: AxNode } | undefined => {
    for (const s of snaps.values()) {
      const node = s.refs.get(ref);
      if (node) return { app: s.app, ...(s.pid ? { pid: s.pid } : {}), node };
    }
    return undefined;
  };

  const snapshot: Tool = {
    decl: {
      name: "ui_snapshot",
      description:
        'Read the accessibility tree of the frontmost app (or the named one): one element a line, with a ref like @s3:e7 for those you can act on, its actions in [..], its value after =. Cheaper and more exact than pixels; use the refs with ui_act. The page of a browser or an Electron app is in it too, cut to its part on screen and about 150 elements; in a browser you rarely need it: click with computer click x y "name" straight from the screenshot and scroll with computer scroll. When it says it was cut, call ui_snapshot with root=<ref> of the part you need (a ref with no [..] is only for root). Example: ui_snapshot({"app":"Safari"})',
      parameters: {
        type: "object",
        properties: {
          app: { type: "string", description: "An app's name; default the frontmost." },
          window: { type: "string", description: "Part of the title of one of the app's windows: that window's tree (also covered or on another desktop). Default the request's target window, else the app's focused one." },
          root: { type: "string", description: "A ref from an earlier snapshot: list only what is below it." },
        },
      },
    },
    scheduling: "when_idle",
    lane: "serial",
    effect: "none",
    async run(args, ctx: ToolContext) {
      let app: string | undefined;
      let root: string | undefined;
      let wantWindow: string | undefined;
      try {
        app = optStr(args, "app", 200);
        root = optStr(args, "root", 100);
        wantWindow = optStr(args, "window", 200)?.trim() || undefined;
      } catch (e) {
        return argResult(e);
      }
      if (!ctx.host.ax) return notAvailable;
      // No app named: the request's target, when it has one (docs/livedesk.md#two-pointers), not whatever is in front.
      const cur = targetOf(target, ctx.request);
      const named = app;
      if (!app && !root && cur) app = cur.bundle ?? cur.app;
      // A denied app's tree is not read either: a password manager's lists are what it guards.
      if (app && isDenied({ app }, denyApps)) return { ok: false, error: offLimits(app) };
      if (!app) {
        const denied = await checkFront(ctx.host, denyApps);
        if (denied) return { ok: false, error: denied };
      }
      if (ctx.signal.aborted) throw new Cancelled();
      // A window: named now (of the app named, else of the target), else the request's target window when the snapshot is of that app.
      let windowId: number | undefined;
      let windowTitle: string | undefined;
      if (wantWindow && !root) {
        let owner: { app: string; pid: number } | undefined = cur && (!named || named.toLowerCase() === cur.app.toLowerCase() || named.toLowerCase() === cur.bundle?.toLowerCase()) ? cur : undefined;
        if (!owner && named) {
          const o = await ctx.host.openApp(named).catch(() => undefined);
          if (o) owner = { app: o.app, pid: o.pid };
        }
        if (!owner) return { ok: false, code: "NOT_FOUND", error: "which app's window? give app too" };
        const w = await findWindow(ctx.host, owner, wantWindow);
        if (typeof w === "string") return { ok: false, code: "NOT_FOUND", error: w };
        windowId = w.id;
        windowTitle = w.title;
      } else if (!root && cur?.window && (!named || named.toLowerCase() === cur.app.toLowerCase() || named.toLowerCase() === cur.bundle?.toLowerCase())) {
        windowId = cur.window.id;
        windowTitle = cur.window.title;
      }
      // A browser's whole tree is thousands of nodes the model pays for: its page cut to what is on screen and acted on.
      const web = !root && (app ? isChromiumName(app) : isChromium((await ctx.host.frontmostApp().catch(() => undefined))?.bundle));
      try {
        const snap = await ctx.host.axSnapshot({ ...(app ? { app } : {}), ...(windowId ? { window: windowId } : {}), ...(root ? { root } : {}), interactive: true, ...(web ? { maxNodes: WEB_MAX_NODES } : {}) });
        if (isDenied({ app: snap.app }, denyApps)) return { ok: false, error: offLimits(snap.app) };
        remember(snap);
        // The app named is the request's target from now on (its bundle kept when it is the same process), and the window named its target window.
        if ((named || wantWindow) && snap.pid)
          setTarget(target, ctx.request, { app: snap.app, pid: snap.pid, ...(cur?.pid === snap.pid && cur.bundle ? { bundle: cur.bundle } : {}), ...(windowId && wantWindow ? { window: { id: windowId, ...(windowTitle ? { title: windowTitle } : {}) } } : {}) }, ctx);
        return {
          ok: true,
          read: READ_ONLY,
          ...(!named && cur ? { app: `${cur.app}, the app this request is about (no app named)` } : {}),
          complete: snap.complete,
          ...(web ? { note: `a browser's snapshot: its page's part on screen, at most ${WEB_MAX_NODES} elements. To click on the page, computer click x y "name" from the screenshot is faster` } : {}),
          tree: snapshotText(snap),
        };
      } catch (e) {
        return axFailure(e, "snapshot");
      }
    },
  };

  const act: Tool = {
    decl: {
      name: "ui_act",
      description:
        'Act on an element from the last ui_snapshot by its ref, in the background: no pointer moves and the app is not brought forward, so the person keeps working. Actions: press, focus, setValue (with value), showMenu, increment, decrement, scrollTo, select (a row, a cell, a menu or pop-up choice), confirm (what Return does in a field, after setValue), raise (a window, without activating its app); use one from its [..] list. A sharp screenshot follows. Example: ui_act({"ref":"@s3:e7","action":"press"})',
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "A ref from ui_snapshot, like @s3:e7." },
          action: { type: "string", enum: ACTIONS },
          value: { type: "string", description: "The text for setValue." },
        },
        required: ["ref", "action"],
      },
    },
    scheduling: "when_idle",
    lane: "serial",
    // Focus, scrollTo and raise say `none` (ctx.effect).
    effect: "screen",
    async run(args, ctx: ToolContext) {
      let ref: string;
      let action: AxAction;
      let value: string | undefined;
      try {
        ref = str(args, "ref", 100);
        const a = str(args, "action", 40);
        const found = ACTIONS.find((x) => x === a);
        if (!found) return { ok: false, error: `"action" must be one of ${ACTIONS.join(", ")}` };
        action = found;
        value = typeof args.value === "string" ? args.value : undefined;
        if (action === "setValue" && value === undefined) return { ok: false, error: 'setValue needs "value"' };
      } catch (e) {
        return argResult(e);
      }
      if (!ctx.host.ax) return notAvailable;
      const found = lookup(ref);
      const node = found?.node;
      // The ref's own app (it may be one behind the person's); the app in front for a ref the tool never saw.
      const denied = found ? (isDenied({ app: found.app }, denyApps) ? offLimits(found.app) : null) : await checkFront(ctx.host, denyApps);
      if (denied) return { ok: false, error: denied };
      if (action === "setValue" && node && isSecureRole(node.role)) return { ok: false, error: secureRefusal };
      if (node && !node.actions?.length) return { ok: false, code: "UNSUPPORTED", error: `${ref} has nothing to act on: it marks a part of the tree that was cut`, next: `call ui_snapshot with root=${ref} to read that part` };
      if (ctx.signal.aborted) throw new Cancelled();

      const what = node?.name ? clip(node.name.replace(/\s+/g, " ").trim(), 40) : node ? role(node.role) : "";
      const label = what ? `${action} ${what}` : action;
      const b = node?.box;
      const place = b ? { at: { x: b[0] + b[2] / 2, y: b[1] + b[3] / 2 }, box: { x: b[0], y: b[1], w: b[2], h: b[3] } } : {};
      ctx.inputMode?.("background");
      if (NO_CHANGE.has(action)) ctx.effect?.("none");
      ctx.show({ phase: "start", kind: "element", label, ...place });
      // A page's element: pressed as a person clicks it, at its centre down the ladder; AXPress only where that cannot be.
      let byAx: string | undefined;
      if ((action === "press" || action === "showMenu") && node?.web && b && found?.pid && ctx.host.targetedInput && ctx.host.input) {
        const app = { app: found.app, pid: found.pid };
        const at = { x: b[0] + b[2] / 2, y: b[1] + b[3] / 2 };
        const miss = await landsOn(ctx.host, app, at);
        if (miss) byAx = `its centre is not visible on ${found.app}'s window (${miss.split(" (")[1]?.split(")")[0] ?? "covered"})`;
        else {
          try {
            const d = await deliver(ctx.host, app, at, { kind: "click", x: at.x, y: at.y, ...(action === "showMenu" ? { button: "right" as const } : {}) }, "private", ladder);
            if ("stop" in d) {
              ctx.show({ phase: "failed", kind: "element", label, ...place });
              return { ok: false, code: "FAILED", error: d.stop, next: axAdvice("FAILED", action) };
            }
            if (d.trace.rung !== "event") {
              ctx.show({ phase: "done", kind: "element", label, ...place });
              const how = d.trace.rung === "private" ? "through the private route (no pointer moved)" : `with the person's pointer, borrowed while they were not using it${d.trace.restored === false ? "" : " and put back"}`;
              return {
                ok: true,
                rung: d.trace.rung,
                ...(d.trace.ms !== undefined ? { ms: d.trace.ms } : {}),
                clicked: [Math.round(at.x * 1000), Math.round(at.y * 1000)],
                check: `a page's element: ${action === "showMenu" ? "right-clicked" : "clicked"} at its centre ${how}, not pressed by accessibility. What it did shows on the sharp screenshot that follows: look before you say anything is done`,
              };
            }
            byAx = d.trace.why ?? "the later rungs could not click";
          } catch (e) {
            ctx.show({ phase: e instanceof Cancelled ? "cancelled" : "failed", kind: "element", label, ...place });
            throw e;
          }
        }
      }
      try {
        const acted = await ctx.host.axAct(ref, action, value);
        ctx.show({ phase: "done", kind: "element", label, ...place });
        const r = actedResult(action, value, acted, node?.web === true);
        return byAx ? { ...r, rung: "accessibility", note: `pressed by accessibility, as it could not be clicked: ${byAx.slice(0, 200)}` } : r;
      } catch (e) {
        ctx.show({ phase: e instanceof Cancelled ? "cancelled" : "failed", kind: "element", label, ...place });
        const r = axFailure(e, action);
        // The model can fall back to the pointer: give it the element's centre on its grid.
        if (b && (r.code === "UNSUPPORTED" || r.code === "FAILED" || r.code === "TIMEOUT"))
          return { ...r, at: [Math.round((b[0] + b[2] / 2) * 1000), Math.round((b[1] + b[3] / 2) * 1000)] };
        return r;
      } finally {
        if (!ctx.signal.aborted) ctx.wantScreenshot();
      }
    },
  };

  return { snapshot, act };
}
