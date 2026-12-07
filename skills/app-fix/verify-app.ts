#!/usr/bin/env bun
/**
 * verify-app: screenshots an app page across widths, languages and themes in headless Chrome and
 * reports, as JSON, what a person would otherwise have to spot by eye (skills/app-fix/SKILL.md).
 * Needs only Bun and a Chrome/Chromium binary; imports nothing outside this folder.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Cdp, type CdpEvent, findChrome, launch } from "./cdp.ts";

export const HELP = `verify-app: screenshot an app page across a matrix and report problems.

  bun verify-app.ts <url> [--path /p ...] [--widths 375,1440] [--langs zh,en] [--themes light,dark]
                    [--out <dir>] [--label before|after|<name>] [--json]
  bun verify-app.ts compare <before-dir> <after-dir> [--json]

Each combination of path x width x language x theme gets a fresh browser profile, is loaded, waited
on (network idle and no layout change for 500 ms, at most 15 s), screenshotted full-page to
<out>/<label>/<path>-<width>-<lang>-<theme>.png and checked for: console errors and uncaught
exceptions, failed requests (4xx/5xx/network), horizontal overflow (with the widest offending
elements), full-bleed (body margin, a framed or letterboxed app), <html lang> not following the
language, a page background that does not follow the theme, and - once per path and width - inputs
under 16 px on a phone width (iOS zooms) and Enter during input-method composition sending.
<out>/<label>/report.json has everything, "notChecked" lists the rules this tool does not check.

How language and theme are set (docs/app-spec.md#app-pages, the package template's <head> script):
  - the ?lang=<lang> and ?theme=<light|dark> hints the panel and embed widgets pass, added to the URL;
  - and the system, for a page that follows it: prefers-color-scheme through Emulation.setEmulatedMedia,
    navigator.language(s) and Accept-Language through Emulation.setLocaleOverride and the user agent's
    acceptLanguage. Each combination starts with empty localStorage, so no saved choice interferes.
Widths take an optional height: 390x844. Under 768 px the page is emulated as a touch phone at 2x.
Requests to /_space/* (the platform's scripts, 404 without the router) and /favicon.ico are not
counted as failures; they are listed under "ignored".

compare reads both report.json files and lists, per combination, the findings that disappeared,
the new ones, and whether the screenshot bytes changed.

Exit: 0 clean, 1 findings (or, for compare, findings new or remaining), 2 usage error or cannot run.
Chrome: $CHROME, "${"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}", then
google-chrome, google-chrome-stable, chromium, chromium-browser on PATH. It runs headless on a
temporary profile with --disable-updater-scheduler, so Google Chrome starts no GoogleUpdater.`;

export const NOT_CHECKED = [
  "message box rule 1, the rest: Enter sends and Shift+Enter adds a line (only 'Enter while composing does not send' is checked)",
  "message box rule 2: the model can be picked from the space's options",
  "message box rule 3: files can be attached",
  "message box rule 4: the answer keeps the content's language",
  "every visible string switches with the 中 / EN switch (only <html lang> is checked; look at the screenshots)",
  "the theme button cycles system -> light -> dark and the choice survives a reload",
  "no light flash before the first paint in the dark theme",
  "colour contrast",
  "a real input method on a real phone (composition is simulated with synthetic events)",
];

export type Size = { w: number; h: number };
export type RunArgs = { cmd: "run"; url: string; paths: string[]; widths: Size[]; langs: string[]; themes: ("light" | "dark")[]; out?: string; label: string; json: boolean };
export type CompareArgs = { cmd: "compare"; before: string; after: string; json: boolean };
export type Args = RunArgs | CompareArgs | { cmd: "help" };

export class UsageError extends Error {}
/** Something outside the page stops the run (no Chrome, no server): exit 2. */
export class CannotRun extends Error {}

const list = (v: string | undefined, flag: string): string[] => {
  const items = (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!items.length) throw new UsageError(`${flag} needs a value`);
  return items;
};

export function parseArgs(argv: string[]): Args {
  if (argv.includes("--help") || argv.includes("-h")) return { cmd: "help" };
  const json = argv.includes("--json");
  const rest = argv.filter((a) => a !== "--json");
  if (rest[0] === "compare") {
    if (rest.length !== 3) throw new UsageError("usage: bun verify-app.ts compare <before-dir> <after-dir> [--json]");
    return { cmd: "compare", before: rest[1]!, after: rest[2]!, json };
  }
  let url: string | undefined;
  const paths: string[] = [];
  const out: Partial<RunArgs> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const v = () => {
      const x = rest[++i];
      if (x === undefined || x.startsWith("--")) throw new UsageError(`${a} needs a value`);
      return x;
    };
    if (a === "--path") {
      const p = v();
      if (!p.startsWith("/")) throw new UsageError(`--path must start with /: ${p}`);
      paths.push(p);
    } else if (a === "--widths") {
      out.widths = list(v(), a).map((s) => {
        const m = /^(\d{3,4})(?:x(\d{3,5}))?$/.exec(s);
        const w = Number(m?.[1]);
        if (!m || w < 240 || w > 3840) throw new UsageError(`--widths: ${s} is not a width from 240 to 3840 (optionally WxH)`);
        return { w, h: m[2] ? Number(m[2]) : w < 768 ? 812 : 900 };
      });
    } else if (a === "--langs") {
      out.langs = list(v(), a).map((l) => {
        if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(l)) throw new UsageError(`--langs: ${l} is not a language tag`);
        return l;
      });
    } else if (a === "--themes") {
      out.themes = list(v(), a).map((t) => {
        if (t !== "light" && t !== "dark") throw new UsageError(`--themes: ${t} is not light or dark`);
        return t;
      });
    } else if (a === "--out") out.out = v();
    else if (a === "--label") {
      const l = v();
      if (!/^[A-Za-z0-9._-]{1,40}$/.test(l) || l.startsWith(".")) throw new UsageError(`--label: ${l} must be letters, digits, . _ - (at most 40)`);
      out.label = l;
    } else if (a.startsWith("--")) throw new UsageError(`unknown option ${a} (bun verify-app.ts --help)`);
    else if (url) throw new UsageError(`one URL only; got ${url} and ${a}`);
    else url = a;
  }
  if (!url) throw new UsageError("give the page's URL, e.g. bun verify-app.ts http://127.0.0.1:3000/ (bun verify-app.ts --help)");
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new UsageError(`not a URL: ${url}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError(`only http(s) URLs: ${url}`);
  return {
    cmd: "run",
    url: u.href,
    paths: paths.length ? paths : [u.pathname + u.search],
    widths: out.widths ?? [{ w: 375, h: 812 }, { w: 1440, h: 900 }],
    langs: out.langs ?? ["zh", "en"],
    themes: out.themes ?? ["light", "dark"],
    ...(out.out ? { out: out.out } : {}),
    label: out.label ?? "check",
    json,
  };
}

/** A file-name-safe name for a page path: "/" is "root", "/notes/12?x=1" is "notes-12". */
export function slugPath(path: string): string {
  const s = path.split(/[?#]/)[0]!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return s || "root";
}

/** The URL of one combination: the path on the given origin, with the panel's ?lang and ?theme hints. */
export function comboUrl(base: string, path: string, lang: string, theme: string): string {
  const u = new URL(path, base);
  u.searchParams.set("lang", lang);
  u.searchParams.set("theme", theme);
  return u.href;
}

export type FindingKind = "console" | "exception" | "request" | "overflow" | "full-bleed" | "lang" | "theme" | "input-zoom" | "ime-enter";
export type Finding = { kind: FindingKind; key: string; message: string; detail?: unknown };
export type Combo = { path: string; width: number; height: number; lang: string; theme: string; url: string; screenshot: string; bytes: number; settled: boolean; findings: Finding[] };
export type Report = { tool: "verify-app"; version: 1; ok: boolean; label: string; url: string; startedAt: string; chrome: string; dir: string; results: Combo[]; ignored: string[]; notChecked: string[] };

export const comboKey = (c: Pick<Combo, "path" | "width" | "lang" | "theme">) => `${slugPath(c.path)}-${c.width}-${c.lang}-${c.theme}`;

/** Text with the origins taken out, so a finding keeps its identity across ports and hosts. */
export function stable(text: string): string {
  return text.replace(/https?:\/\/[^/\s"')]+/g, "").replace(/\s+/g, " ").trim().slice(0, 200);
}

/** A failed request that is not the app's fault: the platform's scripts (404 without the router), the browser's favicon probe. */
export function ignoredRequest(url: string, status: number): string | undefined {
  let p: string;
  try {
    p = new URL(url).pathname;
  } catch {
    return undefined;
  }
  if (p.startsWith("/_space/") && status === 404) return `${p} ${status}: a platform script, served only through the router`;
  if (p === "/favicon.ico") return `${p} ${status || "failed"}: the browser's own favicon request`;
  return undefined;
}

export function shapeReport(meta: Omit<Report, "tool" | "version" | "ok" | "notChecked">): Report {
  return { tool: "verify-app", version: 1, ok: meta.results.every((r) => r.findings.length === 0), ...meta, notChecked: NOT_CHECKED };
}

export type CompareResult = {
  ok: boolean;
  before: string;
  after: string;
  findingsFixed: number;
  findingsNew: number;
  findingsRemaining: number;
  combos: { key: string; screenshotChanged: boolean; fixed: Finding[]; new: Finding[]; remaining: number }[];
  onlyBefore: string[];
  onlyAfter: string[];
};

/** Findings that disappeared and appeared per combination; `changed` says whether a combination's screenshot bytes differ. */
export function compareReports(before: Report, after: Report, changed: (b: Combo, a: Combo) => boolean): CompareResult {
  const bMap = new Map(before.results.map((c) => [comboKey(c), c]));
  const aMap = new Map(after.results.map((c) => [comboKey(c), c]));
  const combos: CompareResult["combos"] = [];
  for (const [key, b] of bMap) {
    const a = aMap.get(key);
    if (!a) continue;
    const aKeys = new Set(a.findings.map((f) => f.key));
    const bKeys = new Set(b.findings.map((f) => f.key));
    combos.push({
      key,
      screenshotChanged: changed(b, a),
      fixed: b.findings.filter((f) => !aKeys.has(f.key)),
      new: a.findings.filter((f) => !bKeys.has(f.key)),
      remaining: a.findings.filter((f) => bKeys.has(f.key)).length,
    });
  }
  const sum = (f: (c: CompareResult["combos"][number]) => number) => combos.reduce((n, c) => n + f(c), 0);
  const r = {
    before: before.dir,
    after: after.dir,
    findingsFixed: sum((c) => c.fixed.length),
    findingsNew: sum((c) => c.new.length),
    findingsRemaining: sum((c) => c.remaining),
    combos,
    onlyBefore: [...bMap.keys()].filter((k) => !aMap.has(k)),
    onlyAfter: [...aMap.keys()].filter((k) => !bMap.has(k)),
  };
  return { ok: r.findingsNew === 0 && r.findingsRemaining === 0 && after.ok, ...r };
}

// ---------------------------------------------------------------- in the page

/** Runs in the page: overflow, full-bleed, lang, theme. Plain JS once serialised; keep it self-contained. */
function pageProbe(want: { lang: string; theme: string }) {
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
  const rgba = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
  const opaque = (c: string) => {
    const v = rgba(c);
    return v.length >= 3 && (v.length < 4 || v[3]! > 0.5);
  };
  const bgOf = (el: Element | null): string => {
    for (let e = el; e; e = e.parentElement) {
      const c = getComputedStyle(e).backgroundColor;
      if (opaque(c)) return c;
    }
    // Below the content the point is on <html>, which shows the body's background (CSS propagates it to the canvas).
    for (const e of [document.body, document.documentElement]) {
      const c = e ? getComputedStyle(e).backgroundColor : "";
      if (opaque(c)) return c;
    }
    return matchMedia("(prefers-color-scheme: dark)").matches && getComputedStyle(document.documentElement).colorScheme.includes("dark") ? "rgb(18, 18, 18)" : "rgb(255, 255, 255)";
  };
  const lum = (c: string) => {
    const [r, g, b] = rgba(c).map((x) => x / 255);
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const body = document.body;
  const out = { overflow: null as null | { scrollWidth: number; viewport: number; offenders: { selector: string; left: number; right: number }[] }, fullBleed: [] as string[], lang: "", theme: "" };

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
    const pageBg = bgOf(body);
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
        const framed = parseFloat(cs.borderTopLeftRadius) > 0 || cs.boxShadow !== "none" || parseFloat(cs.borderLeftWidth) > 0 || parseFloat(cs.borderRightWidth) > 0 || (opaque(cs.backgroundColor) && cs.backgroundColor !== pageBg);
        if (framed) {
          out.fullBleed.push(`${sel(el)} frames the app: ${gapL} px left and ${gapR} px right of it show the page around it`);
          next.length = 0;
          break;
        }
      }
      level = next;
    }
  }

  const htmlLang = document.documentElement.lang || "";
  const base = want.lang.split("-")[0]!.toLowerCase();
  if (!htmlLang) out.lang = `<html lang> is empty; ${want.lang} was asked for`;
  else if (!htmlLang.toLowerCase().startsWith(base)) out.lang = `<html lang="${htmlLang}"> while ${want.lang} was asked for: the page did not take the language`;

  const center = document.elementFromPoint(vw / 2, Math.min(vh / 2, 400));
  const bg = bgOf(center ?? body);
  const l = lum(bg);
  if (want.theme === "dark" && l > 0.6) out.theme = `the page's background is light (${bg}) in the dark theme`;
  if (want.theme === "light" && l < 0.25) out.theme = `the page's background is dark (${bg}) in the light theme`;
  return out;
}

/** Runs in the page: visible text inputs, with their font size; marks the first three for the IME probe. */
function inputProbe() {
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

/** Runs in the page: Enter during composition in field `i`; the caller blocks and counts network requests meanwhile. */
async function imeProbe(i: number) {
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

const call = (fn: Function, ...args: unknown[]) => `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(",")})`;

// ---------------------------------------------------------------- one combination

type Ctx = { cdp: Cdp; userAgent: string; ignored: Set<string> };

async function runCombo(ctx: Ctx, base: string, path: string, size: Size, lang: string, theme: string, dir: string, inputs: boolean): Promise<Combo> {
  const { cdp } = ctx;
  const { browserContextId } = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true });
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const s = <T = Record<string, unknown>>(m: string, p: Record<string, unknown> = {}, t?: number) => cdp.send<T>(m, p, sessionId, t);
  const url = comboUrl(base, path, lang, theme);
  const findings: Finding[] = [];
  const add = (f: Finding) => {
    if (!findings.some((x) => x.key === f.key)) findings.push(f);
  };
  const requests = new Map<string, { url: string; method: string; long: boolean }>();
  let inflight = 0, lastNet = Date.now(), loaded = false, blocking = false, blocked = 0;
  const off = cdp.on((e: CdpEvent) => {
    if (e.sessionId !== sessionId) return;
    const p = e.params as Record<string, any>;
    switch (e.method) {
      case "Page.loadEventFired": loaded = true; break;
      case "Fetch.requestPaused":
        if (blocking) {
          blocked++;
          void s("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => {});
        } else void s("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
        break;
      case "Network.requestWillBeSent": {
        if (requests.has(p.requestId)) break; // a redirect
        const long = p.type === "EventSource";
        requests.set(p.requestId, { url: p.request.url, method: p.request.method, long });
        if (!long) inflight++;
        lastNet = Date.now();
        break;
      }
      case "Network.responseReceived": {
        const st = p.response.status as number;
        const r = requests.get(p.requestId);
        if (st >= 400 && r && !blocking) {
          const why = ignoredRequest(r.url, st);
          if (why) ctx.ignored.add(why);
          else add({ kind: "request", key: `request:${r.method} ${stable(r.url)} ${st}`, message: `${r.method} ${r.url} answered ${st}`, detail: { url: r.url, status: st } });
        }
        break;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed": {
        const r = requests.get(p.requestId);
        if (r && !r.long && inflight > 0) inflight--;
        lastNet = Date.now();
        if (e.method === "Network.loadingFailed" && r && !p.canceled && !blocking && p.errorText !== "net::ERR_BLOCKED_BY_CLIENT") {
          const why = ignoredRequest(r.url, 0);
          if (why) ctx.ignored.add(why);
          else add({ kind: "request", key: `request:${r.method} ${stable(r.url)} ${p.errorText}`, message: `${r.method} ${r.url} failed: ${p.errorText}`, detail: { url: r.url, error: p.errorText } });
        }
        break;
      }
      case "Runtime.consoleAPICalled":
        if ((p.type === "error" || p.type === "assert") && !blocking) {
          const text = (p.args as { value?: unknown; description?: string }[]).map((a) => (a.value !== undefined ? String(a.value) : a.description ?? "")).join(" ");
          add({ kind: "console", key: `console:${stable(text)}`, message: `console.${p.type}: ${text.slice(0, 500)}` });
        }
        break;
      case "Runtime.exceptionThrown": {
        if (blocking) break;
        const d = p.exceptionDetails;
        const text = String(d.exception?.description ?? d.text ?? "exception").split("\n")[0]!;
        add({ kind: "exception", key: `exception:${stable(text)}`, message: `uncaught: ${text.slice(0, 500)}`, detail: { url: d.url, line: d.lineNumber } });
        break;
      }
      case "Log.entryAdded":
        if (p.entry.level === "error" && p.entry.source !== "network" && !blocking) add({ kind: "console", key: `console:${stable(p.entry.text)}`, message: `${p.entry.source}: ${String(p.entry.text).slice(0, 500)}` });
        break;
    }
  });
  try {
    await Promise.all(["Page.enable", "Runtime.enable", "Network.enable", "Log.enable"].map((m) => s(m)));
    const mobile = size.w < 768;
    await s("Emulation.setDeviceMetricsOverride", { width: size.w, height: size.h, deviceScaleFactor: mobile ? 2 : 1, mobile });
    if (mobile) await s("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    const locale = lang === "zh" ? "zh-CN" : lang;
    await s("Emulation.setLocaleOverride", { locale }).catch(() => {});
    await s("Network.setUserAgentOverride", { userAgent: ctx.userAgent, acceptLanguage: `${locale},${lang};q=0.9` });
    const nav = await s<{ errorText?: string }>("Page.navigate", { url });
    if (nav.errorText) throw new CannotRun(`the page did not load: ${url} (${nav.errorText}). Is the app running? Try: curl -sI '${url}'`);
    // Settle: the load event, then no request in flight or started for 500 ms and the layout unchanged for 500 ms.
    const deadline = Date.now() + 15_000;
    let last = "", stableSince = Date.now(), settled = false;
    while (Date.now() < deadline) {
      await Bun.sleep(100);
      if (!loaded) continue;
      const { result } = await s<{ result: { value?: string } }>("Runtime.evaluate", { expression: "[document.documentElement.scrollWidth, document.documentElement.scrollHeight, document.getElementsByTagName('*').length].join()", returnByValue: true });
      if (result.value !== last) {
        last = result.value ?? "";
        stableSince = Date.now();
      }
      if (inflight === 0 && Date.now() - lastNet >= 500 && Date.now() - stableSince >= 500) {
        settled = true;
        break;
      }
    }
    const probe = await s<{ result: { value: ReturnType<typeof pageProbe> }; exceptionDetails?: unknown }>("Runtime.evaluate", { expression: call(pageProbe, { lang, theme }), returnByValue: true });
    const v = probe.result.value;
    if (v?.overflow) {
      const o = v.overflow;
      add({ kind: "overflow", key: "overflow", message: `horizontal overflow: the document is ${o.scrollWidth} px wide in a ${o.viewport} px viewport${o.offenders.length ? `; widest: ${o.offenders.map((x) => `${x.selector} (${x.left}..${x.right})`).join(", ")}` : ""}`, detail: o });
    }
    for (const f of v?.fullBleed ?? []) add({ kind: "full-bleed", key: `full-bleed:${stable(f.replace(/\d+(\.\d+)? px/g, "N px"))}`, message: f });
    if (v?.lang) add({ kind: "lang", key: "lang", message: v.lang });
    if (v?.theme) add({ kind: "theme", key: "theme", message: v.theme });

    const metrics = await s<{ cssContentSize: { width: number; height: number } }>("Page.getLayoutMetrics");
    const clip = { x: 0, y: 0, width: Math.min(Math.max(size.w, Math.ceil(metrics.cssContentSize.width)), 4000), height: Math.min(Math.max(size.h, Math.ceil(metrics.cssContentSize.height)), 16000), scale: 1 };
    const shot = await s<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip }, 60_000);
    const file = join(dir, `${slugPath(path)}-${size.w}-${lang}-${theme}.png`);
    const bytes = await Bun.write(file, Buffer.from(shot.data, "base64"));

    if (inputs) {
      const ip = await s<{ result: { value: ReturnType<typeof inputProbe> } }>("Runtime.evaluate", { expression: call(inputProbe), returnByValue: true });
      const { small, ime } = ip.result.value ?? { small: [], ime: [] };
      if (mobile) for (const f of small) add({ kind: "input-zoom", key: `input-zoom:${f.selector}`, message: `${f.selector} has font-size ${f.fontSize} at ${size.w} px: under 16 px, iOS zooms the page when it is focused`, detail: f });
      if (ime.length) {
        blocking = true; // from here on, every request is failed before it leaves and nothing counts as a finding of the page
        await s("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
        for (let i = 0; i < ime.length; i++) {
          const before = blocked;
          const r = await s<{ result: { value: Awaited<ReturnType<typeof imeProbe>> } }>("Runtime.evaluate", { expression: call(imeProbe, i), returnByValue: true, awaitPromise: true });
          const res = r.result.value;
          if (!res) continue;
          const what = [res.changed ? "the field was emptied or replaced" : "", blocked > before ? `${blocked - before} request(s) started` : "", res.sends ? `${res.sends} WebSocket send(s)` : "", res.submits ? "a form was submitted" : ""].filter(Boolean);
          if (what.length) add({ kind: "ime-enter", key: `ime-enter:${ime[i]}`, message: `Enter while an input method composes in ${ime[i]} acted as a send (${what.join(", ")}); it must do nothing (docs/app-spec.md#pages-with-a-message-box rule 1)` });
        }
      }
    }
    return { path, width: size.w, height: size.h, lang, theme, url, screenshot: file, bytes, settled, findings };
  } finally {
    off();
    await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

// ---------------------------------------------------------------- commands

export async function run(a: RunArgs, chrome: string): Promise<Report> {
  const out = resolve(a.out ?? mkdtempSync(join(tmpdir(), "verify-app-")));
  const dir = join(out, a.label);
  mkdirSync(dir, { recursive: true });
  const browser = await launch(chrome);
  const stop = () => void browser.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const version = await browser.cdp.send<{ userAgent: string }>("Browser.getVersion");
    const ctx: Ctx = { cdp: browser.cdp, userAgent: version.userAgent.replace("HeadlessChrome", "Chrome"), ignored: new Set() };
    const results: Combo[] = [];
    const startedAt = new Date().toISOString();
    for (const path of a.paths)
      for (const size of a.widths)
        for (const lang of a.langs)
          for (const theme of a.themes) results.push(await runCombo(ctx, a.url, path, size, lang, theme, dir, lang === a.langs[0] && theme === a.themes[0]));
    const report = shapeReport({ label: a.label, url: a.url, startedAt, chrome, dir, results, ignored: [...ctx.ignored] });
    await Bun.write(join(dir, "report.json"), JSON.stringify(report, null, 2));
    return report;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await browser.close();
  }
}

async function readReport(dir: string): Promise<Report> {
  const f = Bun.file(join(dir, "report.json"));
  if (!(await f.exists())) throw new CannotRun(`${dir} has no report.json; run: bun verify-app.ts <url> --out <dir> --label <name> first`);
  const r = (await f.json()) as Report;
  if (r.tool !== "verify-app" || !Array.isArray(r.results)) throw new CannotRun(`${join(dir, "report.json")} is not a verify-app report`);
  return { ...r, dir: resolve(dir) };
}

export async function compare(beforeDir: string, afterDir: string): Promise<CompareResult> {
  const [b, a] = await Promise.all([readReport(beforeDir), readReport(afterDir)]);
  const bytes = new Map<string, Uint8Array>();
  for (const c of [...b.results, ...a.results]) {
    const f = Bun.file(c.screenshot);
    bytes.set(c.screenshot, (await f.exists()) ? await f.bytes() : new Uint8Array());
  }
  return compareReports(b, a, (x, y) => !Buffer.from(bytes.get(x.screenshot)!).equals(Buffer.from(bytes.get(y.screenshot)!)));
}

function table(r: Report): string {
  const lines = r.results.map((c) => `${c.findings.length ? "FAIL" : "ok  "}  ${c.path.padEnd(16)} ${String(c.width).padStart(4)}  ${c.lang.padEnd(5)} ${c.theme.padEnd(5)} ${c.findings.length} finding(s)${c.settled ? "" : " (did not settle in 15 s)"}${c.findings.map((f) => `\n        - [${f.kind}] ${f.message}`).join("")}`);
  return [...lines, "", `${r.ok ? "clean" : `${r.results.reduce((n, c) => n + c.findings.length, 0)} finding(s)`}; not checked: ${r.notChecked.length} rule(s), see report.json`, `screenshots and report: ${r.dir}`].join("\n");
}

function compareTable(c: CompareResult): string {
  const lines = c.combos.map((x) => `${x.key.padEnd(30)} screenshot ${x.screenshotChanged ? "changed" : "same   "}  fixed ${x.fixed.length}  new ${x.new.length}  remaining ${x.remaining}${[...x.fixed.map((f) => `\n        - fixed [${f.kind}] ${f.message}`), ...x.new.map((f) => `\n        + new   [${f.kind}] ${f.message}`)].join("")}`);
  if (c.onlyBefore.length) lines.push(`only in before: ${c.onlyBefore.join(", ")}`);
  if (c.onlyAfter.length) lines.push(`only in after: ${c.onlyAfter.join(", ")}`);
  return [...lines, "", `findingsFixed ${c.findingsFixed}, findingsNew ${c.findingsNew}, findingsRemaining ${c.findingsRemaining}`].join("\n");
}

export async function main(argv: string[]): Promise<number> {
  let a: Args;
  try {
    a = parseArgs(argv);
  } catch (e) {
    console.error(`verify-app: ${(e as Error).message}`);
    return 2;
  }
  if (a.cmd === "help") {
    console.log(HELP);
    return 0;
  }
  try {
    if (a.cmd === "compare") {
      const c = await compare(a.before, a.after);
      console.log(a.json ? JSON.stringify(c, null, 2) : compareTable(c));
      return c.ok ? 0 : 1;
    }
    const chrome = await findChrome();
    if (!chrome) {
      console.error('verify-app: no Chrome or Chromium on this machine (looked at $CHROME, the macOS app, google-chrome, google-chrome-stable, chromium, chromium-browser). Install one or set CHROME=<path>; otherwise write in the report: "could not verify: no Chrome on this machine" and set "verified": false.');
      return 2;
    }
    const r = await run(a, chrome);
    console.log(a.json ? JSON.stringify(r, null, 2) : table(r));
    return r.ok ? 0 : 1;
  } catch (e) {
    console.error(`verify-app: ${(e as Error).message}`);
    return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
