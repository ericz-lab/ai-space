/**
 * The window page's side of the panel frames' bridge (src/renderer/panel/frame-bridge.ts): the
 * client's own settings sections drawn in a panel's Settings page call through here, and the panel
 * host's direct check (`direct.confirm`, with the frame's Space put first). A message
 * counts only from a panel frame of this page on that Space's own origin, and only on a channel of
 * `SETTINGS_TAB_CHANNELS` (what those sections use; nothing that steers the window, its tabs or
 * its bar). The section shown is told with its Space. A frame that asks is sent the client's state
 * on every change.
 *
 * The Develop page's Preview (docs/electron-desktop.md#the-develop-preview) calls the `preview.*`
 * channels the same way (`NATIVE_CHANNELS`): this page adds the frame's Space, turns the place the
 * panel reports into this page's coordinates (cut to the frame) and says whether anything of this
 * page is over it or the frame is not shown; it looks again whenever this page changes. The main
 * process's `preview` events go to that Space's panel frames only.
 */
import { NATIVE_CHANNELS, type NativeRect, parsePlace, probePoints } from "../../../../../src/space/develop/preview-native.ts";
import { SETTINGS_TAB_CHANNELS } from "../../shared/client-settings.ts";
import { inFrame } from "../../shared/preview.ts";
import { connOfUrl, spaceOrigin } from "../../shared/scheme.ts";
import type { ClientState } from "../../shared/state.ts";
import { space } from "./bridge.ts";

const watchers = new Map<Window, string>();
const PREVIEW_CHANNELS: ReadonlySet<string> = new Set(NATIVE_CHANNELS);

function frameOf(source: MessageEventSource | null, id: string): HTMLIFrameElement | undefined {
  const frame = [...document.querySelectorAll<HTMLIFrameElement>(".dk-frame iframe")].find((f) => f.contentWindow === source);
  return frame && connOfUrl(frame.src) === id ? frame : undefined;
}

// ---- the Develop Preview's place, in this page

type Placed = { frame: HTMLIFrameElement; session: unknown; place: unknown; sent: string };
/** The last place each Space's panel reported, per session: looked at again when this page changes. */
const placed = new Map<string, Placed>();

/** The place in this page's coordinates, and whether this page has something over it (a card, the downloads list) or the frame is hidden. */
function inWindow(frame: HTMLIFrameElement, raw: unknown): { place: unknown; shell: "clear" | "covered" | "hidden" } {
  const p = parsePlace(raw);
  if (!p?.rect) return { place: p ?? { rect: null, covered: false, width: null }, shell: "clear" };
  const fr = frame.getBoundingClientRect();
  const box: NativeRect = { x: fr.left + frame.clientLeft, y: fr.top + frame.clientTop, width: frame.clientWidth, height: frame.clientHeight };
  const rect = inFrame(p.rect, box);
  if (!rect || !frame.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return { place: { ...p, rect }, shell: "hidden" };
  const covered = probePoints(rect).some(({ x, y }) => {
    const top = document.elementFromPoint(x, y);
    return top !== null && top !== frame;
  });
  return { place: { ...p, rect }, shell: covered ? "covered" : "clear" };
}

function sendPlace(id: string, k: string, p: Placed): void {
  if (!p.frame.isConnected) return void placed.delete(k);
  const { place, shell } = inWindow(p.frame, p.place);
  const key = JSON.stringify([place, shell]);
  if (key === p.sent) return;
  p.sent = key;
  void (space.invoke as (c: string, ...a: unknown[]) => Promise<unknown>)("preview.place", id, p.session, place, shell);
}

let looking = false;
/** Something of this page changed (a card, a route, a frame shown or hidden): every place looked at again, once a frame. */
function lookAgain(): void {
  if (looking || !placed.size) return;
  looking = true;
  requestAnimationFrame(() => {
    looking = false;
    for (const [k, p] of placed) sendPlace(k.split("\n")[0]!, k, p);
  });
}

if (typeof window !== "undefined" && space) {
  window.addEventListener("message", (e: MessageEvent) => {
    const id = connOfUrl(`${e.origin}/`);
    const d = e.data as { type?: unknown; id?: unknown; channel?: unknown; args?: unknown } | null;
    if (!id || !d || typeof d !== "object" || (d.type !== "aispace-bridge" && d.type !== "aispace-bridge-watch")) return;
    const frame = frameOf(e.source, id);
    const to = frame?.contentWindow;
    if (!frame || !to) return;
    if (d.type === "aispace-bridge-watch") {
      watchers.set(to, id);
      void space.invoke("state.get").then((s) => to.postMessage({ type: "aispace-bridge-state", state: s }, spaceOrigin(id)));
      return;
    }
    const reply = (m: { value?: unknown; error?: string }) => to.postMessage({ type: "aispace-bridge-reply", id: d.id, ...m }, spaceOrigin(id));
    if (typeof d.channel !== "string" || !Array.isArray(d.args) || d.args.length > 4) return reply({ error: "not allowed" });
    const invoke = space.invoke as (c: string, ...a: unknown[]) => Promise<unknown>;
    if (PREVIEW_CHANNELS.has(d.channel)) {
      watchers.set(to, id);
      // Where the page goes: this page's coordinates, looked at again whenever this page changes.
      if (d.channel === "preview.place") {
        const k = `${id}\n${String(d.args[0])}`;
        const p: Placed = { frame, session: d.args[0], place: d.args[1], sent: "" };
        placed.set(k, p);
        sendPlace(id, k, p);
        return reply({ value: null });
      }
      invoke(d.channel, id, ...d.args).then(
        (value) => reply({ value }),
        (err: unknown) => reply({ error: err instanceof Error ? err.message : String(err) }),
      );
      return;
    }
    if (!SETTINGS_TAB_CHANNELS.has(d.channel)) return reply({ error: "not allowed" });
    // The section on show belongs to that frame's Space; a direct check is that frame's Space's, whatever the frame says.
    const args = d.channel === "clientSettings.shown" ? [d.args[0] ?? null, id] : d.channel === "direct.confirm" ? [id, d.args[0]] : d.args;
    invoke(d.channel, ...args).then(
      (value) => reply({ value }),
      (err: unknown) => reply({ error: err instanceof Error ? err.message : String(err) }),
    );
  });
  space.on("state", (s: ClientState) => {
    for (const [w, id] of watchers) {
      try {
        w.postMessage({ type: "aispace-bridge-state", state: s }, spaceOrigin(id));
      } catch {
        watchers.delete(w);
      }
    }
    lookAgain();
  });
  // The Preview's events: to that Space's panel frames only.
  space.on("preview", (p) => {
    if (!p || typeof p.conn !== "string") return;
    for (const f of document.querySelectorAll<HTMLIFrameElement>(".dk-frame iframe")) {
      if (connOfUrl(f.src)?.toLowerCase() !== p.conn.toLowerCase()) continue;
      try {
        f.contentWindow?.postMessage({ type: "aispace-bridge-event", event: "preview", payload: p.event }, spaceOrigin(connOfUrl(f.src)!));
      } catch {}
    }
  });
  new MutationObserver(lookAgain).observe(document.documentElement, { attributes: true, childList: true, subtree: true });
  window.addEventListener("resize", lookAgain);
}
