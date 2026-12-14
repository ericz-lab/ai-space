import { CHECK_PATH, PICK_LIMITS, PICK_STYLES, PREVIEW_TAG, PREVIEW_VERSION, type PickedElement, type Trust, fromParent, trustFrom } from "../../space/develop/preview-protocol.ts";
import { cleanUrl } from "../../space/feedback/context.ts";
import { describe, pageTheme } from "./capture.ts";
import { type Lang, pageLang, tr } from "./i18n.ts";
import { createPicker, type Picker } from "./picker.ts";
import css from "./widget.css";

/**
 * The Fix this script in a frame (docs/develop.md#preview): no button, only a listener that lets the
 * Develop page's Preview tab pick an element of this page. It does nothing until the parent sends a
 * `hello` with a token, and then trusts the parent only when the Space that served this script says
 * the token is good and was made for the parent's very origin (`CHECK_PATH`). From then on it answers
 * that origin only, with that token: `pick` turns the shared picker on (picker.ts), and the picked
 * element goes back as selector, tag, text, cleaned HTML, box, address and its computed styles.
 */

/** Token checks one page may ask for: a parent that keeps sending hellos gets nowhere. */
const CHECKS_MAX = 20;

export function startFramed(scriptOrigin: string): void {
  let trusted: Trust | null = null;
  let checks = 0;
  let checking = false;
  let picker: Picker | null = null;

  const post = (t: Trust, type: "ready" | "picked" | "cancelled" | "url", extra: Record<string, unknown> = {}) => {
    try {
      window.parent.postMessage({ tag: PREVIEW_TAG, v: PREVIEW_VERSION, type, token: t.token, ...extra }, t.origin);
    } catch {
      /* the parent went away */
    }
  };
  const here = () => cleanUrl(location.href);

  const verify = async (token: string, origin: string) => {
    if (trusted && trusted.token === token && trusted.origin === origin) return post(trusted, "ready", { url: here() });
    if (checking || checks >= CHECKS_MAX) return;
    checking = true;
    checks++;
    try {
      const r = await fetch(`${scriptOrigin}${CHECK_PATH}?token=${encodeURIComponent(token)}`, { credentials: "omit", cache: "no-store", headers: { accept: "application/json" } });
      const t = trustFrom(r.ok ? await r.json() : null, origin, token);
      if (t) {
        trusted = t;
        post(t, "ready", { url: here() });
      }
    } catch {
      /* no Space behind this script: no picking */
    } finally {
      checking = false;
    }
  };

  const ui = (): Picker => {
    if (picker) return picker;
    const host = document.createElement("space-preview-pick");
    host.style.cssText = "all: initial; position: fixed; z-index: 2147483000; inset: 0; pointer-events: none;";
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = css;
    const root = document.createElement("div");
    root.className = "root";
    shadow.append(style, root);
    (document.body ?? document.documentElement).append(host);
    const lang = (): Lang => pageLang(document);
    const coarse = () => window.matchMedia?.("(pointer: coarse)").matches ?? false;
    picker = createPicker({
      root,
      host,
      words: () => ({ click: tr(lang(), "pickClick"), tap: tr(lang(), "pickTap"), toCancel: tr(lang(), "toCancel"), cancel: tr(lang(), "cancel") }),
      coarse,
      onPick: (el) => {
        if (trusted) post(trusted, "picked", { element: elementOf(el) });
      },
      onStop: () => {},
    });
    // Esc cancels, as on the button's own picking.
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape" && picker?.active && !e.isComposing) {
          e.preventDefault();
          picker.stop();
          if (trusted) post(trusted, "cancelled");
        }
      },
      true,
    );
    root.dataset.theme = pageTheme(document, window);
    root.classList.toggle("coarse", coarse());
    return picker;
  };

  window.addEventListener("message", (e) => {
    const m = fromParent(e, window.parent, trusted);
    if (!m) return;
    if (m.type === "hello") return void verify(m.token, e.origin);
    if (m.type === "pick") ui().start();
    else if (m.type === "cancel") picker?.stop();
    else if (m.type === "back") history.back();
    else if (m.type === "forward") history.forward();
  });
  // A navigation inside the page (its own router) moves the tab's address too.
  const moved = () => trusted && post(trusted, "url", { url: here() });
  window.addEventListener("popstate", moved);
  window.addEventListener("hashchange", moved);
}

/** A picked element as the Preview tab takes it: the button's own description, its computed styles and the page's address. */
export function elementOf(el: Element): PickedElement {
  const d = describe(el);
  const cs = getComputedStyle(el);
  const styles: Record<string, string> = {};
  for (const name of PICK_STYLES) {
    const v = cs.getPropertyValue(name).trim();
    if (v) styles[name] = v.slice(0, PICK_LIMITS.styleValue);
  }
  return { ...d, styles, url: cleanUrl(location.href) };
}
