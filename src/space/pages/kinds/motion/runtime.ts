/**
 * The film clock inside a scene. Every scene is served at `_k/scene/<id>` with this small runtime
 * put first in its <head>, so a scene drawn with ordinary CSS animations needs no code to be
 * seekable: the runtime pauses every animation of the document and sets its `currentTime` to the
 * film's time (`document.getAnimations()`), pauses SVG animations at the same time, sets `--t`
 * (seconds) and `--p` (0..1 through the scene) on <html>, and calls `film.on(fn)` callbacks with
 * `(t, duration)` for anything drawn by hand (canvas, SVG attributes, text). The same t always
 * gives the same frame, forwards or backwards.
 *
 * In the player (`?player` and a parent window) the parent drives it: `{ wpfilm: 1, type: "seek",
 * t }`, and the scene answers `{ wpfilm: 1, type: "ready", scene }` once it can be seeked. Opened on
 * its own it plays itself in a loop; `#t=2.5` holds that moment.
 */

export type SceneInfo = { id: string; duration: number; width?: number; height?: number };

export const RUNTIME_JS = String.raw`(function () {
  if (window.film) return;
  var cfg = window.__wpFilmScene || { id: "", duration: 1 };
  var hooks = [], T = 0, root = document.documentElement, D = cfg.duration;
  var embedded = window.parent !== window && /[?&]player\b/.test(location.search);
  function animations() { try { return document.getAnimations ? document.getAnimations() : []; } catch (e) { return []; } }
  function seek(t) {
    t = Math.max(0, Math.min(D, Number(t) || 0));
    T = t; api.t = t;
    root.style.setProperty("--t", t.toFixed(4));
    root.style.setProperty("--p", (D ? t / D : 0).toFixed(5));
    for (var i = 0; i < hooks.length; i++) { try { hooks[i](t, D); } catch (e) { console.error(e); } }
    var list = animations();
    for (var j = 0; j < list.length; j++) {
      var a = list[j];
      try {
        // A transition starts at a style change, not at the scene's start: it has no place on the clock, so it lands at once.
        if (typeof CSSTransition !== "undefined" && a instanceof CSSTransition) { a.finish(); continue; }
        if (a.playState !== "paused") a.pause();
        a.currentTime = t * 1000;
      } catch (e) {}
    }
    var svgs = document.getElementsByTagName("svg");
    for (var k = 0; k < svgs.length; k++) {
      var s = svgs[k];
      if (s.ownerSVGElement || !s.setCurrentTime) continue;
      try { s.pauseAnimations(); s.setCurrentTime(t); } catch (e) {}
    }
  }
  var loaded = false;
  var api = window.film = {
    t: 0, duration: D, scene: cfg.id,
    on: function (fn) {
      if (typeof fn !== "function") return;
      hooks.push(fn);
      if (loaded) { try { fn(T, D); } catch (e) { console.error(e); } }
    },
    seek: seek,
  };
  function held() { var m = /^#t=(\d+(?:\.\d+)?)$/.exec(location.hash); return m ? Number(m[1]) : null; }
  var raf = 0, t0 = 0;
  function loop(now) {
    if (!t0) t0 = now;
    seek(((now - t0) / 1000) % D);
    raf = requestAnimationFrame(loop);
  }
  // Alone in a window: the frame drawn whole, scaled down to fit.
  function fit() {
    if (!cfg.width || !cfg.height) return;
    var z = Math.min(1, window.innerWidth / cfg.width, window.innerHeight / cfg.height);
    root.style.zoom = z < 1 ? String(z) : "";
  }
  function alone() {
    cancelAnimationFrame(raf); raf = 0; t0 = 0;
    var h = held();
    if (h !== null) seek(h); else raf = requestAnimationFrame(loop);
  }
  function start() {
    loaded = true;
    if (embedded) {
      seek(T);
      window.parent.postMessage({ wpfilm: 1, type: "ready", scene: cfg.id }, "*");
    } else {
      alone();
      fit();
      window.addEventListener("hashchange", alone);
      window.addEventListener("resize", fit);
    }
    // Late fonts and images change nothing about time, but draw the moment again once they are in.
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { seek(T); });
    window.addEventListener("load", function () { seek(T); });
  }
  if (embedded) {
    window.addEventListener("message", function (e) {
      if (e.source !== window.parent) return;
      var m = e.data || {};
      if (m.wpfilm === 1 && m.type === "seek" && typeof m.t === "number") seek(m.t);
    });
  }
  // Hold everything still from the first frame: nothing runs on the wall clock.
  seek(0);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();`;

/** Puts a snippet first in <head> (after the doctype and <html> when there is no <head>). */
export function injectHead(html: string, snippet: string): string {
  const head = /<head\b[^>]*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + snippet + html.slice(head.index + head[0].length);
  const open = /<html\b[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  if (open) return html.slice(0, open.index + open[0].length) + snippet + html.slice(open.index + open[0].length);
  return snippet + html;
}

/**
 * A scene's HTML as the player loads it from `_k/scene/<id>`: a <base> back to the scene file's
 * folder (so its relative links work from there), the scene's facts and the runtime first in its
 * <head>, and the comment overlay at the end of its body in the app's preview.
 */
export function sceneHtml(html: string, file: string, scene: SceneInfo, overlay?: (html: string) => string): string {
  const dir = file.split("/").slice(0, -1).map(encodeURIComponent).join("/");
  const base = `../../${dir ? `${dir}/` : ""}`;
  const facts = JSON.stringify({ id: scene.id, duration: scene.duration, width: scene.width, height: scene.height }).replace(/</g, "\\u003c");
  const snippet = `<base href="${base}"><script>window.__wpFilmScene=${facts};${RUNTIME_JS}</script>`;
  const out = injectHead(html, snippet);
  return overlay ? overlay(out) : out;
}
