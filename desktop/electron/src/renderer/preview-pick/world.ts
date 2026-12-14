/**
 * The Develop page's Preview picker inside a preview view (docs/electron-desktop.md#the-develop-preview).
 * The main process runs this in an isolated world of the previewed page (`PICK_WORLD`), never the
 * page's own: the page shares the DOM with it but none of its objects, cannot call it, and cannot see
 * what it returns. It is the Fix this button's picker (picker.ts), drawn the same way, and the element
 * is described as its framed mode describes one (frame.ts `elementOf`); only the person's own pointer
 * and Esc count (`trustedOnly`). Bundled to dist/preview-pick.js by build.ts.
 *
 * `start()` resolves with the element picked, or null when picking stopped (Esc, `stop()`); the main
 * process takes that answer for the press it made only.
 */
import { pageTheme } from "../../../../../src/web/feedback-widget/capture.ts";
import { elementOf } from "../../../../../src/web/feedback-widget/frame.ts";
import { type Lang, pageLang, tr } from "../../../../../src/web/feedback-widget/i18n.ts";
import { createPicker, type Picker } from "../../../../../src/web/feedback-widget/picker.ts";
import css from "../../../../../src/web/feedback-widget/widget.css";

type Box = { x: number; y: number; w: number; h: number };
type Api = { start(): Promise<unknown>; stop(): void; box(selector: string): Promise<Box | null> };

declare global {
  var __spacePreviewPick: Api | undefined;
}

function install(): Api {
  let picker: Picker | null = null;
  let host: HTMLElement | null = null;
  let done: ((v: unknown) => void) | null = null;
  const finish = (v: unknown) => {
    const d = done;
    done = null;
    d?.(v);
  };
  const ui = (): Picker => {
    if (picker && host?.isConnected) return picker;
    host = document.createElement("space-preview-pick");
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
      trustedOnly: true,
      words: () => ({ click: tr(lang(), "pickClick"), tap: tr(lang(), "pickTap"), toCancel: tr(lang(), "toCancel"), cancel: tr(lang(), "cancel") }),
      coarse,
      onPick: (el) => finish(elementOf(el)),
      onStop: () => finish(null),
    });
    root.dataset.theme = pageTheme(document, window);
    root.classList.toggle("coarse", coarse());
    return picker;
  };
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || !e.isTrusted || e.isComposing || !picker?.active) return;
      e.preventDefault();
      e.stopPropagation();
      picker.stop();
    },
    true,
  );
  return {
    start() {
      finish(null);
      const p = new Promise<unknown>((res) => {
        done = res;
      });
      ui().start();
      return p;
    },
    stop() {
      picker?.stop();
      finish(null);
    },
    async box(selector) {
      let el: Element | null = null;
      try {
        el = document.querySelector(selector);
      } catch {
        return null;
      }
      if (!el) return null;
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
      // The page draws the scroll before the main process takes its picture.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    },
  };
}

globalThis.__spacePreviewPick ??= install();
