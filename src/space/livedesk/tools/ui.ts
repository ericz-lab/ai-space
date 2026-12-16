/**
 * `ui_snapshot` and `ui_act` (docs/livedesk.md#the-accessibility-tree): exact targets from the
 * accessibility tree, acted on without moving the pointer.
 *
 * The snapshot goes to the model as indented text, one node a line, which costs far fewer tokens than
 * the JSON tree. The two tools share the nodes of the last four snapshots (the host keeps as many), so
 * `ui_act` can show the element's box on the overlay and refuse to type into a password field.
 */
import { AX_ACTIONS, type AxActed, AxError, type AxAction, type AxErrorCode, type AxNode, type AxSnapshot, Cancelled, type Tool, type ToolContext } from "../types.ts";
import { argResult, optStr, str } from "./args.ts";
import { checkFront, isDenied, isSecureRole, NO_GUESS, offLimits, secureRefusal } from "./guard.ts";

const ACTIONS: readonly AxAction[] = AX_ACTIONS;
const KEEP = 4;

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
      return `the app's window is not on top there: bring it forward with desk activate first. ${NO_GUESS}`;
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
export function actedResult(action: AxAction, value: string | undefined, acted: AxActed | void): Record<string, unknown> {
  if (action === "setValue") {
    const back = acted?.readBack;
    if (!back) return { ok: true, check: "the value could not be read back: look at the sharp screenshot that follows before you say it took" };
    const asked = value?.length ?? 0;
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
export function uiTools(denyApps: string[]): { snapshot: Tool; act: Tool } {
  /** Per snapshot: its app and its refs' nodes. */
  const snaps = new Map<string, { app: string; refs: Map<string, AxNode> }>();

  const remember = (snap: AxSnapshot) => {
    const refs = new Map<string, AxNode>();
    const walk = (n: AxNode) => {
      if (n.ref) refs.set(n.ref, n);
      for (const c of n.children ?? []) walk(c);
    };
    walk(snap.tree);
    snaps.delete(snap.id);
    snaps.set(snap.id, { app: snap.app, refs });
    while (snaps.size > KEEP) snaps.delete(snaps.keys().next().value as string);
  };
  const lookup = (ref: string): { app: string; node: AxNode } | undefined => {
    for (const s of snaps.values()) {
      const node = s.refs.get(ref);
      if (node) return { app: s.app, node };
    }
    return undefined;
  };

  const snapshot: Tool = {
    decl: {
      name: "ui_snapshot",
      description:
        'Read the accessibility tree of the frontmost app (or the named one): one element a line, with a ref like @s3:e7 for those you can act on, its actions in [..], its value after =. Cheaper and more exact than pixels; use the refs with ui_act. The page of a browser or an Electron app is in it too (the part on screen). When it says it was cut, call ui_snapshot with root=<ref> of the part you need (a ref with no [..] is only for root). Example: ui_snapshot({"app":"Safari"})',
      parameters: {
        type: "object",
        properties: {
          app: { type: "string", description: "An app's name; default the frontmost." },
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
      try {
        app = optStr(args, "app", 200);
        root = optStr(args, "root", 100);
      } catch (e) {
        return argResult(e);
      }
      if (!ctx.host.ax) return notAvailable;
      // A denied app's tree is not read either: a password manager's lists are what it guards.
      if (app && isDenied({ app }, denyApps)) return { ok: false, error: offLimits(app) };
      if (!app) {
        const denied = await checkFront(ctx.host, denyApps);
        if (denied) return { ok: false, error: denied };
      }
      if (ctx.signal.aborted) throw new Cancelled();
      try {
        const snap = await ctx.host.axSnapshot({ ...(app ? { app } : {}), ...(root ? { root } : {}), interactive: true });
        if (isDenied({ app: snap.app }, denyApps)) return { ok: false, error: offLimits(snap.app) };
        remember(snap);
        return { ok: true, read: READ_ONLY, complete: snap.complete, tree: snapshotText(snap) };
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
      try {
        const acted = await ctx.host.axAct(ref, action, value);
        ctx.show({ phase: "done", kind: "element", label, ...place });
        return actedResult(action, value, acted);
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
