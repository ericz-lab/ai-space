/**
 * The functions verify-app.ts runs inside the page (Runtime.evaluate of their source). Each one is
 * plain JS once Bun has stripped the types, and must stay self-contained: no imports, no closures
 * over this module. They collect; verify-app.ts judges, with pure functions it tests.
 */

type Rgba = [number, number, number, number];

/**
 * A resolver from any CSS colour the browser understands (rgb, hex with alpha, hsl, hwb, lab, lch,
 * oklab, oklch, color(), color-mix(), transparent) to sRGB 0..255 and alpha 0..1, or null when it is
 * not a colour. The browser does the parsing: the colour is painted on a 2x1 canvas over black and
 * over white, which gives both the colour and its alpha in sRGB, gamut-mapped as the screen shows it.
 */
export function colourResolver() {
  const canvas = document.createElement("canvas");
  canvas.width = 2;
  canvas.height = 1;
  const g = canvas.getContext("2d", { willReadFrequently: true })!;
  const cache = new Map<string, Rgba | null>();
  return (css: string): Rgba | null => {
    const key = (css || "").trim();
    if (cache.has(key)) return cache.get(key)!;
    let out: Rgba | null = null;
    if (/^transparent$/i.test(key)) out = [0, 0, 0, 0];
    else if (key) {
      g.fillStyle = "#010203";
      g.fillStyle = key;
      const valid = g.fillStyle !== "#010203" || /^#010203$/i.test(key);
      if (valid) {
        g.fillStyle = "#000";
        g.fillRect(0, 0, 1, 1);
        g.fillStyle = "#fff";
        g.fillRect(1, 0, 1, 1);
        g.fillStyle = key;
        g.fillRect(0, 0, 2, 1);
        const d = g.getImageData(0, 0, 2, 1).data;
        // Over black: c*a. Over white: c*a + 255*(1-a).
        const a = Math.max(0, Math.min(1, 1 - (d[4]! - d[0]! + d[5]! - d[1]! + d[6]! - d[2]!) / (3 * 255)));
        out = a < 0.004 ? [0, 0, 0, 0] : [Math.min(255, d[0]! / a), Math.min(255, d[1]! / a), Math.min(255, d[2]! / a), Math.round(a * 1000) / 1000];
      }
    }
    cache.set(key, out);
    return out;
  };
}

/** Installed before the page's own scripts: alert/confirm/prompt answer at once and are recorded. */
export function dialogRecorder() {
  const w = window as unknown as Record<string, unknown> & { __vaDialogs?: { fn: string; message: string }[] };
  const rec: { fn: string; message: string }[] = [];
  Object.defineProperty(w, "__vaDialogs", { value: rec, configurable: false });
  const answers: Record<string, unknown> = { alert: undefined, confirm: false, prompt: null };
  for (const fn of Object.keys(answers)) {
    w[fn] = function (message?: unknown) {
      rec.push({ fn, message: String(message ?? "").slice(0, 120) });
      return answers[fn];
    };
  }
}

/** Overflow, full-bleed, lang, theme, sampled text contrast and the dialogs recorded so far. */
export function pageProbe(want: { lang: string; theme: string }, makeColour: () => (css: string) => Rgba | null) {
  const colour = makeColour();
  const sel = (el: Element): string => {
    const parts: string[] = [];
    let e: Element | null = el;
    for (let i = 0; i < 4 && e && e !== document.documentElement; i++) {
      let s = e.tagName.toLowerCase();
      if (e.id) {
        parts.unshift(`${s}#${CSS.escape(e.id)}`);
        break;
      }
      s += [...e.classList].slice(0, 2).map((c) => `.${CSS.escape(c)}`).join("");
      const p: Element | null = e.parentElement;
      if (p) {
        const same = [...p.children].filter((c) => c.tagName === e!.tagName);
        if (same.length > 1) s += `:nth-of-type(${same.indexOf(e) + 1})`;
      }
      parts.unshift(s);
      e = p;
    }
    return parts.join(" > ");
  };
  const canvasBg = (): Rgba => (matchMedia("(prefers-color-scheme: dark)").matches && getComputedStyle(document.documentElement).colorScheme.includes("dark") ? [18, 18, 18, 1] : [255, 255, 255, 1]);
  const over = (top: Rgba, bottom: Rgba): Rgba => {
    const a = top[3] + bottom[3] * (1 - top[3]);
    if (a <= 0) return [0, 0, 0, 0];
    const ch = (i: number) => (top[i]! * top[3] + bottom[i]! * bottom[3] * (1 - top[3])) / a;
    return [ch(0), ch(1), ch(2), a];
  };
  /** The colour behind an element: its own and its ancestors' backgrounds painted over each other, then the canvas. `image`: one of them has a background image. */
  const behind = (el: Element | null): { rgba: Rgba; css: string; image: boolean } => {
    const layers: Rgba[] = [];
    let image = false, css = "";
    // Below the content the point is on <html>, which shows the body's background (CSS propagates it to the canvas).
    for (let e = el === document.documentElement ? document.body ?? el : el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.backgroundImage !== "none") image = true;
      const c = colour(cs.backgroundColor);
      if (c && c[3] > 0) {
        layers.push(c);
        if (!css && c[3] > 0.5) css = cs.backgroundColor;
        if (c[3] >= 0.999) break;
      }
    }
    let rgba = canvasBg();
    for (let i = layers.length - 1; i >= 0; i--) rgba = over(layers[i]!, rgba);
    return { rgba, css: css || `rgb(${rgba.slice(0, 3).map(Math.round).join(", ")})`, image };
  };
  const lum = (c: Rgba) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const body = document.body;
  const out = {
    overflow: null as null | { scrollWidth: number; viewport: number; offenders: { selector: string; left: number; right: number }[] },
    fullBleed: [] as string[],
    lang: "",
    theme: "",
    contrast: [] as { selector: string; text: string; fg: Rgba; bg: Rgba }[],
    dialogs: ((window as unknown as { __vaDialogs?: { fn: string; message: string }[] }).__vaDialogs ?? []).slice(0, 5),
  };

  const scrollWidth = Math.max(document.documentElement.scrollWidth, body?.scrollWidth ?? 0);
  if (scrollWidth > vw + 1 && body) {
    const offenders: { selector: string; left: number; right: number }[] = [];
    const outside = (r: DOMRect) => r.right > vw + 1 || r.left < -1;
    const clipped = (el: Element) => {
      for (let e = el.parentElement; e && e !== body; e = e.parentElement) {
        const cs = getComputedStyle(e);
        if (cs.overflowX !== "visible" || cs.position === "fixed") return true;
      }
      return getComputedStyle(el).position === "fixed";
    };
    const all = body.querySelectorAll("*");
    for (let i = 0; i < all.length && i < 5000; i++) {
      const el = all[i]!;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || !outside(r) || clipped(el)) continue;
      const pr = el.parentElement?.getBoundingClientRect();
      if (pr && el.parentElement !== body && outside(pr)) continue; // the parent already sticks out: report the parent
      offenders.push({ selector: sel(el), left: Math.round(r.left), right: Math.round(r.right) });
    }
    offenders.sort((a, b) => b.right - b.left - (a.right - a.left));
    out.overflow = { scrollWidth, viewport: vw, offenders: offenders.slice(0, 5) };
  }

  if (body) {
    const m = getComputedStyle(body);
    const margins = [m.marginTop, m.marginRight, m.marginBottom, m.marginLeft].map((x) => parseFloat(x) || 0);
    if (margins.some((x) => x > 0)) out.fullBleed.push(`body has a margin (${margins.join(" ")} px): the page does not reach the window's edges`);
    const pageBg = behind(body).rgba;
    const same = (a: Rgba, b: Rgba) => a.slice(0, 3).every((v, i) => Math.abs(v - b[i]!) < 3);
    let level: Element[] = [...body.children];
    for (let depth = 0; depth < 4 && level.length && out.fullBleed.length < 2; depth++) {
      const next: Element[] = [];
      for (const el of level) {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (cs.position === "fixed" || cs.display === "none") continue;
        next.push(...el.children);
        if (r.width < vw * 0.6 || r.height < vh * 0.5) continue;
        const gapL = Math.round(r.left), gapR = Math.round(vw - r.right);
        if (gapL < 2 && gapR < 2) continue;
        const own = colour(cs.backgroundColor);
        const framed = parseFloat(cs.borderTopLeftRadius) > 0 || cs.boxShadow !== "none" || parseFloat(cs.borderLeftWidth) > 0 || parseFloat(cs.borderRightWidth) > 0 || (!!own && own[3] > 0.5 && !same(own, pageBg));
        if (framed) {
          out.fullBleed.push(`${sel(el)} frames the app: ${gapL} px left and ${gapR} px right of it show the page around it`);
          next.length = 0;
          break;
        }
      }
      level = next;
    }
    // Cards on a wall: the layout's regions are framed boxes a few pixels in from the window's edges,
    // with the page's background between them (page padding). At least two such boxes, or one taller
    // than a quarter of the window, so a lone composer or a toast with a margin stays quiet.
    if (!out.fullBleed.length) {
      const skip = /^(input|textarea|select|button|img|video|canvas|iframe|dialog|svg|picture|a|label)$/i;
      const cards: { selector: string; gapL: number; gapR: number; height: number }[] = [];
      let level2: Element[] = [...body.children];
      for (let depth = 0; depth < 6 && level2.length && cards.length < 6; depth++) {
        const next: Element[] = [];
        for (const el of level2) {
          const cs = getComputedStyle(el);
          if (cs.display === "none" || cs.position === "fixed" || cs.position === "absolute" || skip.test(el.tagName) || el.closest("dialog,[popover]")) continue;
          const r = el.getBoundingClientRect();
          const frame = parseFloat(cs.borderTopLeftRadius) > 0 && (parseFloat(cs.borderLeftWidth) > 0 || cs.boxShadow !== "none" || (() => {
            const own = colour(cs.backgroundColor);
            return !!own && own[3] > 0.5 && !same(own, behind(el.parentElement).rgba);
          })());
          const gapL = Math.round(r.left), gapR = Math.round(vw - r.right);
          const nearEdge = (gapL >= 2 && gapL <= 48) || (gapR >= 2 && gapR <= 48);
          if (frame && r.width >= vw * 0.2 && r.height >= 80 && nearEdge) {
            cards.push({ selector: sel(el), gapL, gapR, height: Math.round(r.height) });
            continue; // a card's insides are its own business
          }
          next.push(...el.children);
        }
        level2 = next;
      }
      const left = cards.find((c) => c.gapL >= 2 && c.gapL <= 48), right = cards.find((c) => c.gapR >= 2 && c.gapR <= 48);
      if (left && right && (cards.length >= 2 || cards[0]!.height >= vh * 0.25))
        out.fullBleed.push(`the app is laid out as cards on a wall: ${right !== left ? `${left.selector} (${left.gapL} px from the left edge) and ${right.selector} (${right.gapR} px from the right edge) are framed boxes with the page's background around them` : `${left.selector} (${left.gapL} px from the left edge, ${right.gapR} px from the right) is a framed box with the page's background around it`}; regions should reach the window's edges, split by 1px rules (docs/app-spec.md#app-pages rule 1)`);
    }
  }

  const htmlLang = document.documentElement.lang || "";
  const base = want.lang.split("-")[0]!.toLowerCase();
  if (!htmlLang) out.lang = `<html lang> is empty; ${want.lang} was asked for`;
  else if (!htmlLang.toLowerCase().startsWith(base)) out.lang = `<html lang="${htmlLang}"> while ${want.lang} was asked for: the page did not take the language`;

  const center = document.elementFromPoint(vw / 2, Math.min(vh / 2, 400));
  const bg = behind(center ?? body);
  const l = lum(bg.rgba);
  if (want.theme === "dark" && l > 0.6) out.theme = `the page's background is light (${bg.css}) in the dark theme`;
  if (want.theme === "light" && l < 0.25) out.theme = `the page's background is dark (${bg.css}) in the light theme`;

  // Contrast: the parents of visible text, at most 400, skipping text over images, disabled controls and invisible text.
  if (body) {
    const seen = new Set<Element>();
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n && seen.size < 400; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || seen.has(el) || !(n.textContent ?? "").trim()) continue;
      seen.add(el);
      if (el.closest("script,style,noscript,template,svg,[hidden],[aria-hidden='true'],:disabled,[aria-disabled='true'],option,select")) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const cs = getComputedStyle(el);
      const fg = colour(cs.webkitTextFillColor || cs.color);
      if (!fg || fg[3] < 0.1) continue; // gradient or clipped text paints with something else
      let opacity = 1;
      for (let e: Element | null = el; e; e = e.parentElement) opacity *= parseFloat(getComputedStyle(e).opacity) || 1;
      const b = behind(el);
      if (b.image) continue;
      out.contrast.push({ selector: sel(el), text: (n.textContent ?? "").trim().slice(0, 24), fg: [fg[0], fg[1], fg[2], fg[3] * opacity], bg: b.rgba });
    }
  }
  return out;
}

/** Visible text, grouped by the element that holds it, and the values of visible fields. Bounded: 1500 entries of 2000 characters. */
export function textProbe() {
  const sel = (el: Element) => el.tagName.toLowerCase() + (el.id ? `#${el.id}` : [...el.classList].slice(0, 2).map((c) => `.${c}`).join(""));
  const out: { selector: string; text: string; field: boolean; inSelect: boolean; code: boolean; editable: boolean }[] = [];
  const body = document.body;
  if (!body) return out;
  const own = new Map<Element, string>();
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n && own.size < 1500; n = walker.nextNode()) {
    const el = n.parentElement;
    const t = n.textContent ?? "";
    if (!el || !t.trim()) continue;
    if (el.closest("script,style,noscript,template,textarea")) continue;
    if (!el.closest("select,option,datalist")) {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    }
    own.set(el, ((own.get(el) ?? "") + t).slice(0, 2000));
  }
  for (const [el, text] of own) {
    out.push({ selector: sel(el), text, field: false, inSelect: !!el.closest("select,option,datalist"), code: !!el.closest("pre,code,kbd,samp"), editable: (el as HTMLElement).isContentEditable });
  }
  for (const el of document.querySelectorAll<HTMLInputElement>("input")) {
    if (/^(hidden|password|file|checkbox|radio|range|color|submit|button|reset|image)$/.test(el.type) || !el.value) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    out.push({ selector: sel(el) + (el.name ? `[name="${el.name}"]` : ""), text: el.value.slice(0, 2000), field: true, inSelect: !!el.list, code: false, editable: false });
  }
  return out;
}

/** Field values and button labels cut off by their own box, and the native date and time inputs. */
export function fieldProbe() {
  const sel = (el: Element) => el.tagName.toLowerCase() + (el.id ? `#${el.id}` : [...el.classList].slice(0, 2).map((c) => `.${c}`).join("")) + ((el as HTMLInputElement).name ? `[name="${(el as HTMLInputElement).name}"]` : "");
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  };
  const canvas = document.createElement("canvas").getContext("2d")!;
  const textWidth = (el: Element, text: string) => {
    const cs = getComputedStyle(el);
    canvas.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    return canvas.measureText(text).width;
  };
  const clipped: { selector: string; what: string; text: string; need: number; box: number }[] = [];
  for (const el of document.querySelectorAll<HTMLInputElement>("input")) {
    if (!/^(text|search|email|url|tel|number|)$/.test(el.type) || !el.value || !visible(el)) continue;
    const cs = getComputedStyle(el);
    const box = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const need = textWidth(el, el.value);
    // Typed text longer than the field scrolls, as it should: only a value the page put there (not focused) counts.
    if (need > box + 1 && document.activeElement !== el) clipped.push({ selector: sel(el), what: "value", text: el.value.slice(0, 40), need: Math.round(need), box: Math.round(box) });
  }
  for (const el of document.querySelectorAll<HTMLSelectElement>("select")) {
    const opt = el.selectedOptions[0];
    if (el.multiple || !opt || !visible(el)) continue;
    const cs = getComputedStyle(el);
    // Chrome draws its arrow inside the content box unless appearance is none; leave it 20 px.
    const box = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - (cs.appearance === "none" ? 0 : 20);
    const need = textWidth(el, opt.text.trim());
    if (need > box + 2) clipped.push({ selector: sel(el), what: "selected option", text: opt.text.trim().slice(0, 40), need: Math.round(need), box: Math.round(box) });
  }
  for (const el of document.querySelectorAll<HTMLElement>("button, input[type=button], input[type=submit], [role=button]")) {
    const text = (el instanceof HTMLInputElement ? el.value : el.innerText).trim();
    if (!text || !visible(el)) continue;
    const cs = getComputedStyle(el);
    if (cs.overflowX === "visible" && cs.textOverflow !== "ellipsis") continue;
    if (el.scrollWidth > el.clientWidth + 1) clipped.push({ selector: sel(el), what: "label", text: text.slice(0, 40), need: el.scrollWidth, box: el.clientWidth });
  }
  const dates = [...document.querySelectorAll<HTMLInputElement>("input")].filter((el) => /^(date|time|datetime-local|month|week)$/.test(el.type)).map((el) => ({ selector: sel(el), type: el.type }));
  return { clipped: clipped.slice(0, 8), dates };
}

/** The page's own scripts as text: same-origin files outside /_space/, and inline scripts; at most 30, 3 MB each. */
export async function scriptProbe() {
  const urls = new Set<string>();
  for (const s of document.scripts) if (s.src) urls.add(s.src);
  for (const e of performance.getEntriesByType("resource") as PerformanceResourceTiming[]) {
    if (e.initiatorType === "script" || /\.(m?js|ts|tsx|jsx)(\?|$)/.test(e.name)) urls.add(e.name);
  }
  const out: { file: string; text: string }[] = [];
  for (const u of urls) {
    let url: URL;
    try {
      url = new URL(u, location.href);
    } catch {
      continue;
    }
    if (url.origin !== location.origin || url.pathname.startsWith("/_space/") || out.length >= 30) continue;
    try {
      const r = await fetch(url.href, { credentials: "same-origin" });
      if (!r.ok) continue;
      const text = await r.text();
      out.push({ file: url.pathname, text: text.slice(0, 3_000_000) });
    } catch { /* gone or refused: nothing to scan */ }
  }
  let n = 0;
  for (const s of document.scripts) if (!s.src && s.textContent?.trim()) out.push({ file: `${location.pathname} inline script ${++n}`, text: s.textContent.slice(0, 200_000) });
  return out;
}

/** The icons the page declares, with their text when they are SVG; the origin's /icon.svg; whether Bun's HTML import built the page. */
export async function iconProbe() {
  const get = async (href: string) => {
    try {
      const r = await fetch(href, { credentials: "same-origin" });
      const type = r.headers.get("content-type") ?? "";
      if (!r.ok) return null;
      const text = await r.text();
      return /svg/.test(type) || /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/.test(text) ? text.slice(0, 200_000) : null;
    } catch {
      return null;
    }
  };
  const declared: { href: string; text: string | null }[] = [];
  for (const l of document.querySelectorAll<HTMLLinkElement>("link[rel~='icon' i], link[rel='apple-touch-icon' i]")) if (l.href) declared.push({ href: l.href, text: await get(l.href) });
  const servedHref = new URL("/icon.svg", location.origin).href;
  const servedText = declared.some((d) => d.href === servedHref) ? null : await get(servedHref);
  const bunBundle = [...document.querySelectorAll<HTMLScriptElement>("script[type=module][src]")].some((s) => /\/chunk-[a-z0-9]{6,}\.js$/.test(new URL(s.src).pathname));
  return { declared, served: servedText ? { href: servedHref, text: servedText } : null, bunBundle };
}

/** Visible text inputs, with their font size; marks the first three for the IME probe. */
export function inputProbe() {
  const fields = [...document.querySelectorAll<HTMLElement>("input, textarea, select, [contenteditable=''], [contenteditable='true']")].filter((el) => {
    if (el instanceof HTMLInputElement && /^(hidden|checkbox|radio|button|submit|reset|range|color|file|image)$/.test(el.type)) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && !(el as HTMLInputElement).disabled;
  });
  const sel = (el: Element) => el.tagName.toLowerCase() + (el.id ? `#${el.id}` : [...el.classList].slice(0, 2).map((c) => `.${c}`).join("")) + ((el as HTMLInputElement).name ? `[name="${(el as HTMLInputElement).name}"]` : "");
  const small = fields.filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).slice(0, 5).map((el) => ({ selector: sel(el), fontSize: getComputedStyle(el).fontSize }));
  const typed = fields.filter((el) => !(el instanceof HTMLSelectElement)).slice(0, 3);
  typed.forEach((el, i) => el.setAttribute("data-verify-app-ime", String(i)));
  return { small, ime: typed.map(sel) };
}

/** Enter during composition in field `i`; the caller blocks and counts network requests meanwhile. */
export async function imeProbe(i: number) {
  const el = document.querySelector<HTMLElement>(`[data-verify-app-ime="${i}"]`);
  if (!el) return null;
  const w = window as unknown as { __vaSends?: number; __vaSubmits?: number };
  if (w.__vaSends === undefined) {
    w.__vaSends = 0;
    w.__vaSubmits = 0;
    WebSocket.prototype.send = function () { w.__vaSends!++; };
    document.addEventListener("submit", (e) => { w.__vaSubmits!++; e.preventDefault(); }, true);
  }
  const sends = w.__vaSends, submits = w.__vaSubmits;
  const editable = !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement);
  el.focus();
  if (editable) el.textContent = "你好";
  else {
    (el as HTMLInputElement).value = "你好";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
  const read = () => (editable ? el.textContent : (el as HTMLInputElement).value);
  const before = read();
  el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
  el.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "ni" }));
  const key = (type: string) => {
    const e = new KeyboardEvent(type, { key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing: true });
    Object.defineProperty(e, "keyCode", { get: () => 229 });
    Object.defineProperty(e, "which", { get: () => 229 });
    el.dispatchEvent(e);
  };
  key("keydown");
  key("keyup");
  await new Promise((r) => setTimeout(r, 400));
  const changed = !el.isConnected || read() !== before;
  el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));
  return { changed, sends: w.__vaSends! - sends!, submits: w.__vaSubmits! - submits! };
}

/** <html lang>, the address, and localStorage (keys and values, at most 200). */
export function langState() {
  const keys: { key: string; value: string }[] = [];
  try {
    for (let i = 0; i < localStorage.length && i < 200; i++) {
      const key = localStorage.key(i)!;
      keys.push({ key, value: (localStorage.getItem(key) ?? "").slice(0, 200) });
    }
  } catch { /* storage refused */ }
  return { lang: document.documentElement.lang || "", href: location.href, keys };
}

/**
 * Presses the page's language switch towards `to` ("en" or "zh") as a person would, and says what
 * it pressed, or null when the page has none: a button, link, tab or radio reading EN / English
 * (中 / 中文), a 中 / EN toggle, or a <select> with both languages. Visible ones first; a hidden one
 * (in a closed menu) still counts, since the menu is a way to reach it.
 */
export function pressLangSwitch(to: "en" | "zh") {
  const want = to === "en" ? /^(en|eng|english)$/i : /^(中|中文|简体中文|简体|汉|zh)$/i;
  const toggle = /^(中\s*[/|·]\s*en|en\s*[/|·]\s*中|中文\s*[/|·]\s*english|english\s*[/|·]\s*中文)$/i;
  const label = (el: Element) => ((el as HTMLElement).innerText ?? el.textContent ?? "").trim() || (el.getAttribute("aria-label") ?? "").trim();
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  };
  const all = [...document.querySelectorAll<HTMLElement>("button, a, [role=button], [role=radio], [role=tab], [role=menuitemradio], [role=option], [role=switch], label, [data-lang]")];
  const exact = all.filter((el) => want.test(label(el)) || el.dataset.lang?.toLowerCase().startsWith(to));
  const toggles = all.filter((el) => toggle.test(label(el).replace(/\s+/g, " ")));
  const selects = [...document.querySelectorAll<HTMLSelectElement>("select")].filter((s) => {
    const opts = [...s.options];
    return opts.some((o) => /^(zh|中)/i.test(o.value) || /^(中文|简体中文|中)$/.test(o.text.trim())) && opts.some((o) => /^en/i.test(o.value) || /^(english|en)$/i.test(o.text.trim()));
  });
  const pick = (xs: HTMLElement[]) => xs.find(visible) ?? null;
  const el = pick(exact) ?? pick(toggles) ?? pick(selects) ?? exact[0] ?? toggles[0] ?? selects[0] ?? null;
  if (!el) return null;
  if (el instanceof HTMLSelectElement) {
    const o = [...el.options].find((x) => (to === "en" ? /^en/i.test(x.value) || /^(english|en)$/i.test(x.text.trim()) : /^(zh|中)/i.test(x.value) || /^(中文|简体中文|中)$/.test(x.text.trim())))!;
    el.value = o.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return `the language select (${o.text.trim()})`;
  }
  el.click();
  return `"${label(el).slice(0, 20)}"`;
}

/** Saves the given values in localStorage, before the next navigation. */
export function seedLang(entries: { key: string; value: string }[]) {
  for (const e of entries) {
    try { localStorage.setItem(e.key, e.value); } catch { /* storage refused */ }
  }
}
