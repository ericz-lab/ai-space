import { letterOf } from "../letter-key.ts";
import { passShellKeys } from "../shell-keys.ts";
import type { FrameLook } from "./bridge.ts";

/**
 * A component's frame (docs/dashboards.md#the-frame). The answer is a page of ours that holds the
 * component in a second sandboxed frame. The Content-Security-Policy covers both: scripts and styles
 * written in the document run, pictures only from `data:`, and nothing reaches a network. The second
 * frame is what stops a component from carrying its data away by navigating: a frame's navigation is
 * checked against its parent's `frame-src`, which is `'none'`. A form may be submitted, so that a component hears
 * its `submit` (without `allow-forms` a browser drops it unsaid), but to nowhere: `form-action` is `'none'`.
 * A link is asked of the page around it (`open` in bridge.ts), which shows the person the address first.
 *
 * The policy is in the page as well as in the header: the desktop client puts a header of its own on
 * every page of a Space (desktop/electron/src/main/proxy.ts), which would leave the network open.
 */
const POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; frame-src 'none'; base-uri 'none'; form-action 'none'";
export const FRAME_CSP = `sandbox allow-scripts allow-forms; ${POLICY}`;

const attribute = (s: string) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
/** JSON inside a `<script>`: no `</script>` and no comment can end it early. */
const inScript = (v: unknown) => JSON.stringify(v).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

/** Tells the page above of the shell's shortcuts, pressed here. */
const KEYS = `(${passShellKeys.toString()})((key)=>(window.parent.parent.postMessage({space:1,type:"key",key},"*"),true),${letterOf.toString()})`;

/** `state` is JSON text. The component's own document follows the bridge, so its styles win over the base ones. */
export function frameDocument(c: { html: string; state: string; rev: number }, look: FrameLook): string {
  const vars = Object.entries(look.vars).map(([k, v]) => `${k}:${v}`).join(";");
  const inner = `<!doctype html><html lang="${look.lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>:root{color-scheme:${look.scheme};${vars}}html{background:transparent}body{margin:0;padding:0 14px 14px;color:var(--text);font:14px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}</style><script>(${bridge.toString()})(${inScript(JSON.parse(c.state))},${c.rev},${inScript(look)});${KEYS}</script>\n${c.html}`;
  return `<!doctype html><html lang="${look.lang}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}"><title></title><style>:root{color-scheme:${look.scheme}}html,body{height:100%;margin:0;background:transparent}iframe{display:block;width:100%;height:100%;border:0}</style><iframe sandbox="allow-scripts allow-forms" srcdoc="${attribute(inner)}"></iframe>`;
}

/**
 * `window.space` in a component. It runs in the frame, sent as text, so it uses nothing from this
 * module. The page that shows the frame is two windows up; it checks every message (bridge.ts).
 */
function bridge(first: unknown, rev: number, look: { lang: string; scheme: string }): void {
  const page = window.parent.parent;
  const tell = (m: object) => page.postMessage({ space: 1, ...m }, "*");
  const copy = (v: unknown): unknown => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
  const listeners = new Set<(state: unknown) => void>();
  let state = first;
  const space = {
    lang: look.lang,
    theme: look.scheme,
    state: {
      get: () => copy(state),
      set(next: unknown) {
        const value = copy(next);
        if (new Blob([JSON.stringify(value)]).size > 1048576) throw new Error("the state must be at most 1 MiB");
        state = value;
        tell({ type: "state", state: value });
      },
    },
    onState(fn: (state: unknown) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    send: (text: unknown) => tell({ type: "send", text: String(text) }),
  };
  Object.defineProperty(window, "space", { value: Object.freeze(space) });
  // A submit the component does not stop itself would be refused, and the refusal's page put in its place.
  addEventListener("submit", (e) => e.preventDefault());
  // Nor can a link be followed here, not even one to a part of the component: its address is taken from the
  // page around it. The page is told the address and asks the person; a part is shown. `_blank` is what the
  // sandbox refuses without a word, so the component stays, whatever its own handlers do with the click;
  // whether they took it for themselves is known when all of them have run.
  const follow = (e: MouseEvent) => {
    const link = e.composedPath().find((n): n is Element => n instanceof Element && n.matches("a, area"));
    const to = (link?.getAttribute("href") ?? link?.getAttribute("xlink:href"))?.trim();
    if (!link || to === undefined || e.button > 1 || /^javascript:/i.test(to)) return;
    link.setAttribute("target", "_blank");
    setTimeout(() => {
      if (e.defaultPrevented) return;
      if (to.startsWith("#")) location.hash = to;
      else {
        // No `URL.canParse`: an older web view has none (parse-url.ts).
        let url: string;
        try {
          url = new URL(to, document.baseURI).href;
        } catch {
          return;
        }
        tell({ type: "open", url });
      }
    });
  };
  addEventListener("click", follow, true);
  addEventListener("auxclick", follow, true);
  addEventListener("message", (e) => {
    if (e.source !== page || !e.data || e.data.space !== 1 || e.data.type !== "state") return;
    state = e.data.state;
    for (const fn of listeners) fn(copy(state));
  });
  const height = () => tell({ type: "height", height: Math.ceil(document.documentElement.getBoundingClientRect().height) });
  new ResizeObserver(height).observe(document.documentElement);
  tell({ type: "ready", rev });
}
