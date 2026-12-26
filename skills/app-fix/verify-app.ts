#!/usr/bin/env bun
/**
 * verify-app: screenshots an app page across widths, languages and themes in headless Chrome and
 * reports, as JSON, what a person would otherwise have to spot by eye (skills/app-fix/SKILL.md).
 * Needs only Bun and a Chrome/Chromium binary; imports nothing outside this folder.
 *
 * Every check is mechanical and kept quiet on purpose: a finding a person has to explain away on
 * every run is worse than no check. The in-page probes are in page-probes.ts; what they return is
 * judged here by pure functions (tested in verify-app.test.ts).
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Cdp, type CdpEvent, findChrome, launch } from "./cdp.ts";
import { colourResolver, dialogRecorder, fieldProbe, iconProbe, imeProbe, inputProbe, langState, pageProbe, pressLangSwitch, scriptProbe, seedLang, textProbe } from "./page-probes.ts";

export const HELP = `verify-app: screenshot an app page across a matrix and report problems.

  bun verify-app.ts <url> [--path /p ...] [--widths 375,1440] [--langs zh,en] [--themes light,dark]
                    [--out <dir>] [--label before|after|<name>] [--json]
  bun verify-app.ts --app <name> [--mesh] [--space <space command>] [--path /p ...] [...]
  bun verify-app.ts --open-cmd '<command that prints a one-use URL>' [--path /p ...] [...]
  bun verify-app.ts compare <before-dir> <after-dir> [--json]

Each combination of path x width x language x theme gets a fresh browser profile, is loaded, waited
on (network idle and no layout change for 500 ms, at most 15 s), screenshotted full-page to
<out>/<label>/<path>-<width>-<lang>-<theme>.png (<path> is "root" for /, and a query or hash adds
its slug and a short hash: /?view=words is root--view-words-<hash>) and checked for: console errors and uncaught
exceptions, failed requests (4xx/5xx/network), horizontal overflow (with the widest offending
elements), full-bleed (body margin, a framed or letterboxed app), <html lang> not following the
language, a page background that does not follow the theme, text below 3:1 contrast (sampled),
field values and button labels cut off by their box, raw Markdown shown as text, 12-hour times and
US dates in a Chinese page, raw IANA time zone names, the package template's placeholder copy, and
calls to alert/confirm/prompt while it loads. Once per path and width: inputs under 16 px on a phone
width (iOS zooms), Enter during input-method composition sending, and the language order (a ?lang
hint beats the saved choice; after the 中 / EN switch a reload keeps the switched language; a page
with no switch is a finding). Once per path: native date and time inputs, and alert/confirm/prompt
calls in the page's own scripts. Once per run: the template's icon, or no icon at all.
<out>/<label>/report.json has everything; "notChecked" lists the rules this tool does not check,
"coverage" which combinations ran ("partial": true when not all of 375 and 1440 x zh and en x
light and dark ran: not a full acceptance run).

How language and theme are set (docs/app-spec.md#app-pages, the package template's <head> script):
  - the ?lang=<lang> and ?theme=<light|dark> hints the panel and embed widgets pass, added to the URL;
  - and the system, for a page that follows it: prefers-color-scheme through Emulation.setEmulatedMedia,
    navigator.language(s) and Accept-Language through Emulation.setLocaleOverride and the user agent's
    acceptLanguage. Each combination starts with empty localStorage, so no saved choice interferes.
Widths take an optional height: 390x844. Under 768 px the page is emulated as a touch phone at 2x.
Requests to /_space/* (the platform's scripts, 404 without the router) and /favicon.ico are not
counted as failures; they are listed under "ignored". alert/confirm/prompt are answered at once
(nothing, false, null) so a page that calls one does not stall the run.

An installed package app (docs/app-packages.md#application-entry-gateway) opens only through a
one-use ticket, which becomes a session cookie. --app <name> runs \`space app open <name>\` once
(--mesh adds --mesh, --space names another space command, e.g. a workspace's bin/space), opens the
ticket in its own profile and copies the session cookie into every combination's profile, so each
one still starts with empty storage. --open-cmd runs any shell command that prints such a URL (on
another machine: --open-cmd 'ssh host space app open notes'). A ticket URL given as <url> works too,
for 30 seconds. Paths are on the app's origin; the default is /. With --path only the paths given
run (/ too only when listed); the summary's "paths:" line names them. A combination that did not
settle in 15 s says what kept it busy (no load event, an open request, polling, a layout that kept
changing) and is checked as it was.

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
  "every visible string switches with the 中 / EN switch (only <html lang>, the ?lang hint beating the saved choice and a reload keeping the switch are checked; look at the screenshots)",
  "the theme button cycles system -> light -> dark and the choice survives a reload",
  "no light flash before the first paint in the dark theme",
  "colour contrast beyond the sample (at most 400 text elements per combination, against 3:1; text over images or gradients is skipped)",
  "dates, times and numbers in other formats of the wrong language (only 12-hour times and US dates in a Chinese page, and raw time zone names, are looked for)",
  "dialogs and date pickers that appear only after an interaction (alert/confirm/prompt are found in the page's own scripts; other pickers are not)",
  "an icon that is not the template's but is still a placeholder",
  "a real input method on a real phone (composition is simulated with synthetic events)",
];

/** The full acceptance matrix (docs/app-spec.md#app-pages): a run with less is partial. */
export const FULL_MATRIX = { widths: [375, 1440], langs: ["zh", "en"], themes: ["light", "dark"] } as const;

export type Size = { w: number; h: number };
/** How the page is reached: a URL as given, or a one-use ticket (from `space app open`, a command, or the URL itself). */
export type Target = { kind: "url" } | { kind: "ticket"; url: string } | { kind: "app"; app: string; mesh: boolean; space: string } | { kind: "cmd"; cmd: string };
export type RunArgs = { cmd: "run"; url: string; target?: Target; paths: string[]; widths: Size[]; langs: string[]; themes: ("light" | "dark")[]; out?: string; label: string; json: boolean };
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

/** The package gateway's ticket path (src/space/packages/gateway.ts): a URL on it is a one-use entry, not a page. */
export const TICKET_PATH = "/_space/package-session";

export function parseArgs(argv: string[]): Args {
  if (argv.includes("--help") || argv.includes("-h")) return { cmd: "help" };
  const json = argv.includes("--json");
  const mesh = argv.includes("--mesh");
  const rest = argv.filter((a) => a !== "--json" && a !== "--mesh");
  if (rest[0] === "compare") {
    if (rest.length !== 3) throw new UsageError("usage: bun verify-app.ts compare <before-dir> <after-dir> [--json]");
    return { cmd: "compare", before: rest[1]!, after: rest[2]!, json };
  }
  let url: string | undefined;
  let app: string | undefined, openCmd: string | undefined, space: string | undefined;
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
    } else if (a === "--app") {
      app = v();
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(app)) throw new UsageError(`--app: ${app} is not an app name`);
    } else if (a === "--open-cmd") openCmd = v();
    else if (a === "--space") space = v();
    else if (a.startsWith("--")) throw new UsageError(`unknown option ${a} (bun verify-app.ts --help)`);
    else if (url) throw new UsageError(`one URL only; got ${url} and ${a}`);
    else url = a;
  }
  if ([url, app, openCmd].filter(Boolean).length > 1) throw new UsageError("give one of <url>, --app or --open-cmd");
  if (mesh && !app) throw new UsageError("--mesh goes with --app");
  if (space && !app) throw new UsageError("--space goes with --app");
  const rest2 = {
    widths: out.widths ?? [{ w: 375, h: 812 }, { w: 1440, h: 900 }],
    langs: out.langs ?? ["zh", "en"],
    themes: out.themes ?? ["light", "dark"],
    ...(out.out ? { out: out.out } : {}),
    label: out.label ?? "check",
    json,
  };
  // The origin of a ticket target is known only once the ticket is opened; `url` is filled in then.
  if (app) return { cmd: "run", url: "", target: { kind: "app", app, mesh, space: space ?? "space" }, paths: paths.length ? paths : ["/"], ...rest2 };
  if (openCmd) return { cmd: "run", url: "", target: { kind: "cmd", cmd: openCmd }, paths: paths.length ? paths : ["/"], ...rest2 };
  if (!url) throw new UsageError("give the page's URL, e.g. bun verify-app.ts http://127.0.0.1:3000/, or --app <name> (bun verify-app.ts --help)");
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new UsageError(`not a URL: ${url}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError(`only http(s) URLs: ${url}`);
  if (u.pathname === TICKET_PATH) return { cmd: "run", url: u.origin + "/", target: { kind: "ticket", url: u.href }, paths: paths.length ? paths : ["/"], ...rest2 };
  return { cmd: "run", url: u.href, paths: paths.length ? paths : [u.pathname + u.search], ...rest2 };
}

/** The ticket URL in a command's output: its last line that is an http(s) URL. */
export function ticketFromOutput(output: string): string | undefined {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https?:\/\/\S+$/.test(l));
  return lines.at(-1);
}

/**
 * A file-name-safe name for a page path: "/" is "root", "/notes/12" is "notes-12". A query or hash
 * adds its own slug and a short hash of it, so "/?view=words", "/#/cellar" and "/" never share a
 * screenshot: "/?view=words" is "root--view-words-<hash>". At most about 110 characters.
 */
export function slugPath(path: string): string {
  const slug = (x: string, n: number) => x.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, n).replace(/-+$/, "");
  const at = path.search(/[?#]/);
  const name = slug(at < 0 ? path : path.slice(0, at), 60) || "root";
  const rest = at < 0 ? "" : path.slice(at);
  if (rest === "?" || rest === "#" || rest === "") return name;
  // FNV-1a: the same name on every run and machine, so before/after runs pair up.
  let h = 0x811c9dc5;
  for (const ch of rest) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  const query = slug(rest, 40);
  return `${name}--${query ? `${query}-` : ""}${h.toString(36)}`;
}

/** The URL of one combination: the path on the given origin, with the panel's ?lang and ?theme hints. */
export function comboUrl(base: string, path: string, lang: string, theme: string): string {
  const u = new URL(path, base);
  u.searchParams.set("lang", lang);
  u.searchParams.set("theme", theme);
  return u.href;
}

export type FindingKind =
  | "console" | "exception" | "request" | "overflow" | "full-bleed" | "lang" | "theme" | "input-zoom" | "ime-enter"
  | "icon" | "native-date" | "native-dialog" | "lang-order" | "lang-switch" | "locale-format" | "raw-markdown" | "clipped" | "contrast" | "template-copy";
export type Finding = { kind: FindingKind; key: string; message: string; detail?: unknown };
export type Combo = { path: string; width: number; height: number; lang: string; theme: string; url: string; screenshot: string; bytes: number; settled: boolean; unsettled?: string; findings: Finding[] };
export type Coverage = { widths: number[]; langs: string[]; themes: string[]; combinations: number; missing: string[] };
export type Report = { tool: "verify-app"; version: 2; ok: boolean; partial: boolean; coverage: Coverage; label: string; url: string; startedAt: string; chrome: string; dir: string; results: Combo[]; ignored: string[]; notChecked: string[] };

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

/** Which of the full matrix ran: widths, languages and themes seen in the results, and what is missing from it. */
export function coverageOf(results: Pick<Combo, "width" | "lang" | "theme">[]): Coverage {
  const uniq = <T,>(xs: T[]) => [...new Set(xs)];
  const widths = uniq(results.map((r) => r.width)).sort((a, b) => a - b);
  const langs = uniq(results.map((r) => r.lang.split("-")[0]!.toLowerCase()));
  const themes = uniq(results.map((r) => r.theme));
  const missing: string[] = [];
  for (const w of FULL_MATRIX.widths)
    for (const l of FULL_MATRIX.langs)
      for (const t of FULL_MATRIX.themes) if (!results.some((r) => r.width === w && r.lang.split("-")[0]!.toLowerCase() === l && r.theme === t)) missing.push(`${w}-${l}-${t}`);
  return { widths, langs, themes, combinations: results.length, missing };
}

export function shapeReport(meta: Omit<Report, "tool" | "version" | "ok" | "notChecked" | "partial" | "coverage">): Report {
  const coverage = coverageOf(meta.results);
  return { tool: "verify-app", version: 2, ok: meta.results.every((r) => r.findings.length === 0), partial: coverage.missing.length > 0, coverage, ...meta, notChecked: NOT_CHECKED };
}

// ---------------------------------------------------------------- judging what the page returned

/**
 * The template icons shipped in ai-space, as SHA-256 of `normaliseSvg` of the file. Both templates
 * (skills/space-app/package-template/icon.svg, skills/space-app/templates/icon.svg) have had the same
 * one since they were added (fb3e054c, 71279d8f). When a template icon changes, add the new hash and
 * keep the old ones (apps made earlier still carry them); verify-app.test.ts fails until then. To
 * refresh: `git log --format=%h -- skills/space-app/package-template/icon.svg skills/space-app/templates/icon.svg`,
 * then hash each version with `templateIconHash` (the test prints the hash it misses).
 */
export const TEMPLATE_ICONS: Record<string, string> = {
  "7f9bcce0ebe1d7ed117fdd8ff86d8e0bc56036e1968781a74529ca32324eeb8d": "the package and spec-1 templates' icon (indigo square, white ring), since fb3e054c",
};

/** An SVG with its layout whitespace taken out, so a re-indented copy of the template icon still matches. */
export function normaliseSvg(text: string): string {
  return text.replace(/^﻿/, "").replace(/<\?xml[^>]*\?>/, "").replace(/\s+/g, " ").replace(/>\s+</g, "><").replace(/\s*\/>/g, "/>").trim();
}

export function templateIconHash(text: string): string {
  return new Bun.CryptoHasher("sha256").update(normaliseSvg(text)).digest("hex");
}

export type IconSeen = { declared: { href: string; text: string | null }[]; served: { href: string; text: string } | null; bunBundle: boolean };

/**
 * The icon finding of a run, if any: an icon the page declares (or its /icon.svg) is a template's,
 * or the page declares none while it is built like the package template, whose index.html declares
 * one (a Bun HTML-import bundle, or an installed package). The spec-1 template declares no icon, so
 * a page not built that way is not asked for one.
 */
export function judgeIcon(seen: IconSeen, packageApp: boolean): Finding | undefined {
  const all = [...seen.declared.filter((d) => d.text !== null).map((d) => ({ href: d.href, text: d.text! })), ...(seen.served ? [seen.served] : [])];
  for (const i of all) {
    const known = TEMPLATE_ICONS[templateIconHash(i.text)];
    if (known) return { kind: "icon", key: "icon:template", message: `the app's icon is still the template's (${stable(i.href)}: ${known}): draw one for this app in icon.svg`, detail: { href: i.href } };
  }
  if (!seen.declared.length && (seen.bunBundle || packageApp)) return { kind: "icon", key: "icon:none", message: 'the page declares no icon (<link rel="icon">); the package template\'s index.html links ../icon.svg, which is also the tile' };
  return undefined;
}

/**
 * `src` with the contents of strings, template text, comments and regular expression literals
 * blanked to spaces (same length, so offsets still point into the source), leaving code to search.
 * A lexer of the usual heuristic kind: `/` starts a regular expression after an operator, an
 * opening bracket, a comma or a keyword, and is a division otherwise.
 */
export function codeOnly(src: string): string {
  const out = src.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < out.length; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const stack: number[] = []; // brace depth inside each open template `${`
  let i = 0, prev = "", prevWord = "";
  const regexAfter = /[(,=:[!&|?{};+\-*%<>~^]/;
  const regexWords = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await", "instanceof"]);
  const template = (start: number): number => {
    // From just after a backtick (or a closing `}` of `${`): to the closing backtick, or into `${`.
    let j = start;
    while (j < src.length) {
      const c = src[j]!;
      if (c === "\\") { j += 2; continue; }
      if (c === "`") { blank(start, j); return j + 1; }
      if (c === "$" && src[j + 1] === "{") { blank(start, j); stack.push(0); return j + 2; }
      j++;
    }
    blank(start, j);
    return j;
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === "/" && src[i + 1] === "/") {
      const e = src.indexOf("\n", i);
      const end = e === -1 ? src.length : e;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      const end = e === -1 ? src.length : e + 2;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
      prev = c;
      prevWord = "";
      continue;
    }
    if (c === "`") {
      i = template(i + 1);
      prev = "`";
      prevWord = "";
      continue;
    }
    if (c === "/" && (prev === "" || regexAfter.test(prev) || regexWords.has(prevWord))) {
      let j = i + 1, cls = false;
      while (j < src.length && src[j] !== "\n") {
        const d = src[j]!;
        if (d === "\\") { j += 2; continue; }
        if (d === "[") cls = true;
        else if (d === "]") cls = false;
        else if (d === "/" && !cls) break;
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
      while (i < src.length && /[a-z]/i.test(src[i]!)) i++;
      prev = "/";
      prevWord = "";
      continue;
    }
    if (stack.length) {
      if (c === "{") stack[stack.length - 1]!++;
      else if (c === "}") {
        if (stack[stack.length - 1] === 0) {
          stack.pop();
          i = template(i + 1);
          prev = "`";
          prevWord = "";
          continue;
        }
        stack[stack.length - 1]!--;
      }
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j]!)) j++;
      prevWord = src.slice(i, j);
      prev = "a";
      i = j;
      continue;
    }
    if (!/\s/.test(c)) {
      prev = c;
      prevWord = "";
    }
    i++;
  }
  return out.join("");
}

/**
 * Calls of the browser's native dialogs in a script: `alert(`, `confirm(`, `prompt(`, bare or on
 * `window.` / `globalThis.` / `self.`. Not a method of something else (`x.confirm(`), not a
 * definition (`function confirm(`, `confirm(a) {`), not text in a string or a comment.
 */
export function findDialogCalls(src: string): { fn: string; line: number }[] {
  const code = codeOnly(src);
  const found: { fn: string; line: number }[] = [];
  const re = /(?<![\w$.])(?:(?:window|globalThis|self)\s*\.\s*)?(alert|confirm|prompt)\s*\(/g;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    const before = code.slice(Math.max(0, m.index - 30), m.index);
    if (/\bfunction\s*\*?\s*$/.test(before) || /\b(get|set|async|static)\s+$/.test(before)) continue;
    // A method or function definition: the parameter list is followed by a body.
    let depth = 1, j = m.index + m[0].length;
    while (j < code.length && depth) {
      if (code[j] === "(") depth++;
      else if (code[j] === ")") depth--;
      j++;
    }
    const after = code.slice(j, j + 40).trimStart();
    if (after.startsWith("{") || after.startsWith("=>")) continue;
    found.push({ fn: m[1]!, line: code.slice(0, m.index).split("\n").length });
  }
  return found;
}

/** One element's own text, or a field's value, as the page shows it (page-probes.ts textProbe). */
export type TextSeen = { selector: string; text: string; field: boolean; inSelect: boolean; code: boolean; editable: boolean };

const TWELVE_HOUR = /\b\d{1,2}:\d{2}(?::\d{2})?\s?(?:AM|PM|am|pm|a\.m\.|p\.m\.)(?![A-Za-z])/;
const US_DATE = /\b\d{1,2}\/\d{1,2}\/\d{4}\b/;
const IANA_ZONE = /\b(?:Africa|America|Antarctica|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Z][A-Za-z_]+(?:\/[A-Z][A-Za-z_]+)?/;

/**
 * Formats of the wrong language: in a Chinese page, 12-hour times (08:42 AM) and US dates
 * (12/15/2026), what `toLocaleString()` without the page's language gives in an English browser;
 * in any page, a raw IANA zone name (Asia/Shanghai) outside a <select> or <datalist>, where a
 * person sees an identifier instead of a place. Code blocks and editable text are people's own.
 */
export function wrongFormats(texts: TextSeen[], lang: string): { what: string; selector: string; sample: string }[] {
  const zh = /^zh/i.test(lang);
  const out: { what: string; selector: string; sample: string }[] = [];
  for (const t of texts) {
    if (t.code || t.editable) continue;
    if (zh) {
      const h = TWELVE_HOUR.exec(t.text);
      if (h) out.push({ what: "a 12-hour time", selector: t.selector, sample: h[0] });
      const d = US_DATE.exec(t.text);
      if (d) out.push({ what: "a US-style date", selector: t.selector, sample: d[0] });
    }
    if (!t.inSelect) {
      const z = IANA_ZONE.exec(t.text);
      if (z) out.push({ what: "a raw time zone name", selector: t.selector, sample: z[0] });
    }
  }
  return out;
}

/** Markdown syntax in one text: heading lines, task-list items and **bold** runs. */
export function markdownHits(text: string): number {
  const headings = text.match(/^[ \t]{0,3}#{1,6}[ \t]+\S/gm)?.length ?? 0;
  const tasks = text.match(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]/gm)?.length ?? 0;
  const bold = text.match(/\*\*[^*\n]{1,80}\*\*/g)?.length ?? 0;
  return headings + tasks + bold;
}

/** Elements that show Markdown as plain text: at least two hits in one element, so a lone "#1" or "**" stays quiet. */
export function rawMarkdown(texts: TextSeen[]): { selector: string; hits: number; sample: string }[] {
  return texts.filter((t) => !t.field && !t.code && !t.editable).map((t) => ({ selector: t.selector, hits: markdownHits(t.text), sample: t.text.trim().slice(0, 80) })).filter((x) => x.hits >= 2);
}

/**
 * Copy only the package template has, after `space app create` filled in the title: its placeholder
 * paragraph in both languages and its sample API answer. verify-app.test.ts checks each one is still
 * in the template, so a template change that drops one shows up there.
 */
export const TEMPLATE_COPY = [" is empty so far. In ai-space, press", " 还是空的。在 ai-space 里点", "Hello from "];
/** The placeholder of apps made from the template as it was before; not in it any more. */
const OLDER_TEMPLATE_COPY = [" is empty so far. Tell its assistant", " 还是空的。告诉它的助手"];

export function templateCopy(texts: TextSeen[]): { selector: string; sample: string }[] {
  const out: { selector: string; sample: string }[] = [];
  for (const t of texts) {
    if (t.field || t.editable) continue;
    const hit = [...TEMPLATE_COPY, ...OLDER_TEMPLATE_COPY].find((s) => (s === "Hello from " ? /^Hello from \S/.test(t.text.trim()) : t.text.includes(s)));
    if (hit) out.push({ selector: t.selector, sample: t.text.trim().slice(0, 80) });
  }
  return out;
}

export type Rgba = [number, number, number, number];

/** `top` painted over `bottom` (both 0..255 with alpha 0..1). */
export function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3] + bottom[3] * (1 - top[3]);
  if (a <= 0) return [0, 0, 0, 0];
  const ch = (i: number) => (top[i]! * top[3] + bottom[i]! * bottom[3] * (1 - top[3])) / a;
  return [ch(0), ch(1), ch(2), a];
}

/** WCAG relative luminance of an sRGB colour. */
export function relativeLuminance([r, g, b]: Rgba): number {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(fg: Rgba, bg: Rgba): number {
  const a = relativeLuminance(fg), b = relativeLuminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** One sampled text element: its colour (opacity already applied to alpha) and the opaque background behind it. */
export type ContrastSample = { selector: string; text: string; fg: Rgba; bg: Rgba };

/** Text under 3:1 against what is behind it, worst first, at most five. */
export function lowContrast(samples: ContrastSample[], min = 3): { selector: string; text: string; ratio: number; fg: string; bg: string }[] {
  const hex = (c: Rgba) => `#${c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
  return samples
    .map((s) => {
      const fg = over(s.fg, s.bg);
      return { selector: s.selector, text: s.text, ratio: Math.round(contrastRatio(fg, s.bg) * 100) / 100, fg: hex(fg), bg: hex(s.bg) };
    })
    .filter((x) => x.ratio < min)
    .sort((a, b) => a.ratio - b.ratio)
    .slice(0, 5);
}

/** A key in localStorage that holds a language choice: `my-app.lang`, `lang`, `x:language`, `app_locale`. */
export const isLangKey = (key: string) => /(^|[._:-])(lang|language|locale)$/i.test(key);

/** A saved language value with the language swapped for `to`, in whatever form it was saved (`en`, `"en"`, `en-US`). */
export function swapLang(value: string, to: "zh" | "en"): string {
  const re = /\b(zh|en)(-[A-Za-z]{2,4})?\b/i;
  return re.test(value) ? value.replace(re, to) : to;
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
export function compareReports(before: Pick<Report, "dir" | "results">, after: Pick<Report, "dir" | "results" | "ok">, changed: (b: Combo, a: Combo) => boolean): CompareResult {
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

// ---------------------------------------------------------------- a browser tab

/** An in-page function called with JSON arguments; `colourResolver`'s source goes along as the last one where asked. */
const call = (fn: Function, ...args: unknown[]) => `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(",")})`;
const callWithColour = (fn: Function, ...args: unknown[]) => `(${fn.toString()})(${[...args.map((a) => JSON.stringify(a)), `(${colourResolver.toString()})`].join(",")})`;

type CookieParam = { name: string; value: string; url: string; path?: string; secure?: boolean; httpOnly?: boolean; sameSite?: string; expires?: number };
type Ctx = { cdp: Cdp; userAgent: string; ignored: Set<string>; cookies: CookieParam[]; packageApp: boolean };

type Tab = {
  s: <T = Record<string, unknown>>(m: string, p?: Record<string, unknown>, t?: number) => Promise<T>;
  /** Navigate and wait for the page to settle; false when it did not in 15 s, and `unsettled` says what kept it busy. */
  goto(url: string): Promise<boolean>;
  unsettled?: string;
  reload(): Promise<boolean>;
  evaluate<T>(expression: string, awaitPromise?: boolean): Promise<T | undefined>;
  /** While set, nothing the page does counts as a finding (and with Fetch on, every request is failed before it leaves). */
  quiet: boolean;
  blocked: number;
  close(): Promise<void>;
};

/** A fresh browser profile with one page in it, emulating the size, language and theme; findings go to `add`. */
async function openTab(ctx: Ctx, size: Size, lang: string, theme: string, add: (f: Finding) => void): Promise<Tab> {
  const { cdp } = ctx;
  const { browserContextId } = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true });
  if (ctx.cookies.length) await cdp.send("Storage.setCookies", { cookies: ctx.cookies, browserContextId });
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const s = <T = Record<string, unknown>>(m: string, p: Record<string, unknown> = {}, t?: number) => cdp.send<T>(m, p, sessionId, t);
  const requests = new Map<string, { url: string; method: string; long: boolean }>();
  const open = new Set<string>();
  let inflight = 0, lastNet = Date.now(), loaded = false;
  const tab: Tab = {
    s,
    quiet: false,
    blocked: 0,
    async goto(url) {
      loaded = false;
      const nav = await s<{ errorText?: string }>("Page.navigate", { url });
      if (nav.errorText) throw new CannotRun(`the page did not load: ${url} (${nav.errorText}). Is the app running? Try: curl -sI '${url}'`);
      return settle();
    },
    async reload() {
      loaded = false;
      await s("Page.reload", {});
      return settle();
    },
    async evaluate<T>(expression: string, awaitPromise = false) {
      const r = await s<{ result: { value?: T } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, 60_000);
      return r.result.value;
    },
    async close() {
      off();
      await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
      await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
    },
  };
  // Settle: the load event, then no request in flight or started for 500 ms and the layout unchanged for 500 ms.
  const settle = async () => {
    const deadline = Date.now() + 15_000;
    let last = "", stableSince = Date.now();
    while (Date.now() < deadline) {
      await Bun.sleep(100);
      if (!loaded) continue;
      const v = await tab.evaluate<string>("[document.documentElement.scrollWidth, document.documentElement.scrollHeight, document.getElementsByTagName('*').length].join()").catch(() => "");
      if (v !== last) {
        last = v ?? "";
        stableSince = Date.now();
      }
      if (inflight === 0 && Date.now() - lastNet >= 500 && Date.now() - stableSince >= 500) return true;
    }
    const busy = [...open].map((id) => requests.get(id)?.url).filter(Boolean).map((u) => stable(u!));
    tab.unsettled = !loaded ? "no load event"
      : busy.length ? `requests still open: ${busy.slice(0, 2).join(", ")}${busy.length > 2 ? ` and ${busy.length - 2} more` : ""} (a long poll or a stream not made with EventSource?)`
      : Date.now() - lastNet < 500 ? "requests kept starting (polling?)"
      : "the layout kept changing (an animation or a timer redrawing the page)";
    return false;
  };
  const off = cdp.on((e: CdpEvent) => {
    if (e.sessionId !== sessionId) return;
    const p = e.params as Record<string, any>;
    switch (e.method) {
      case "Page.loadEventFired": loaded = true; break;
      // A native dialog the recorder missed (an iframe, beforeunload): answer it so the page goes on.
      case "Page.javascriptDialogOpening":
        void s("Page.handleJavaScriptDialog", { accept: p.type === "beforeunload" }).catch(() => {});
        if (!tab.quiet && p.type !== "beforeunload") add({ kind: "native-dialog", key: `native-dialog:runtime:${p.type}`, message: `the page opened a native ${p.type}("${String(p.message).slice(0, 80)}") while loading: use an in-page dialog in the page's language and theme` });
        break;
      case "Fetch.requestPaused":
        if (tab.quiet) {
          tab.blocked++;
          void s("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => {});
        } else void s("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
        break;
      case "Network.requestWillBeSent": {
        if (requests.has(p.requestId)) break; // a redirect
        const long = p.type === "EventSource";
        requests.set(p.requestId, { url: p.request.url, method: p.request.method, long });
        if (!long) { inflight++; open.add(p.requestId); }
        lastNet = Date.now();
        break;
      }
      case "Network.responseReceived": {
        const st = p.response.status as number;
        const r = requests.get(p.requestId);
        if (st >= 400 && r && !tab.quiet) {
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
        open.delete(p.requestId);
        lastNet = Date.now();
        if (e.method === "Network.loadingFailed" && r && !p.canceled && !tab.quiet && p.errorText !== "net::ERR_BLOCKED_BY_CLIENT") {
          const why = ignoredRequest(r.url, 0);
          if (why) ctx.ignored.add(why);
          else add({ kind: "request", key: `request:${r.method} ${stable(r.url)} ${p.errorText}`, message: `${r.method} ${r.url} failed: ${p.errorText}`, detail: { url: r.url, error: p.errorText } });
        }
        break;
      }
      case "Runtime.consoleAPICalled":
        if ((p.type === "error" || p.type === "assert") && !tab.quiet) {
          const text = (p.args as { value?: unknown; description?: string }[]).map((a) => (a.value !== undefined ? String(a.value) : a.description ?? "")).join(" ");
          add({ kind: "console", key: `console:${stable(text)}`, message: `console.${p.type}: ${text.slice(0, 500)}` });
        }
        break;
      case "Runtime.exceptionThrown": {
        if (tab.quiet) break;
        const d = p.exceptionDetails;
        const text = String(d.exception?.description ?? d.text ?? "exception").split("\n")[0]!;
        add({ kind: "exception", key: `exception:${stable(text)}`, message: `uncaught: ${text.slice(0, 500)}`, detail: { url: d.url, line: d.lineNumber } });
        break;
      }
      case "Log.entryAdded":
        if (p.entry.level === "error" && p.entry.source !== "network" && !tab.quiet) add({ kind: "console", key: `console:${stable(p.entry.text)}`, message: `${p.entry.source}: ${String(p.entry.text).slice(0, 500)}` });
        break;
    }
  });
  try {
    await Promise.all(["Page.enable", "Runtime.enable", "Network.enable", "Log.enable"].map((m) => s(m)));
    // alert/confirm/prompt answer at once and are recorded, so a page that calls one does not stall the run.
    await s("Page.addScriptToEvaluateOnNewDocument", { source: call(dialogRecorder) });
    const mobile = size.w < 768;
    await s("Emulation.setDeviceMetricsOverride", { width: size.w, height: size.h, deviceScaleFactor: mobile ? 2 : 1, mobile });
    if (mobile) await s("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    const locale = lang === "zh" ? "zh-CN" : lang;
    await s("Emulation.setLocaleOverride", { locale }).catch(() => {});
    await s("Network.setUserAgentOverride", { userAgent: ctx.userAgent, acceptLanguage: `${locale},${lang};q=0.9` });
  } catch (e) {
    await tab.close();
    throw e;
  }
  return tab;
}

// ---------------------------------------------------------------- one combination

type Once = { perPathWidth: boolean; perPath: boolean; perRun: boolean; langOrder: boolean };

async function runCombo(ctx: Ctx, base: string, path: string, size: Size, lang: string, theme: string, dir: string, once: Once): Promise<Combo> {
  const url = comboUrl(base, path, lang, theme);
  const findings: Finding[] = [];
  const add = (f: Finding) => {
    if (!findings.some((x) => x.key === f.key)) findings.push(f);
  };
  const tab = await openTab(ctx, size, lang, theme, add);
  const mobile = size.w < 768;
  try {
    const settled = await tab.goto(url);
    const v = await tab.evaluate<ReturnType<typeof pageProbe>>(callWithColour(pageProbe, { lang, theme }));
    if (v?.overflow) {
      const o = v.overflow;
      add({ kind: "overflow", key: "overflow", message: `horizontal overflow: the document is ${o.scrollWidth} px wide in a ${o.viewport} px viewport${o.offenders.length ? `; widest: ${o.offenders.map((x) => `${x.selector} (${x.left}..${x.right})`).join(", ")}` : ""}`, detail: o });
    }
    for (const f of v?.fullBleed ?? []) add({ kind: "full-bleed", key: `full-bleed:${stable(f.replace(/\d+(\.\d+)? px/g, "N px"))}`, message: f });
    if (v?.lang) add({ kind: "lang", key: "lang", message: v.lang });
    if (v?.theme) add({ kind: "theme", key: "theme", message: v.theme });
    const low = lowContrast(v?.contrast ?? []);
    if (low.length) add({ kind: "contrast", key: "contrast", message: `text under 3:1 contrast: ${low.map((x) => `${x.selector} "${x.text}" ${x.ratio}:1 (${x.fg} on ${x.bg})`).join("; ")}`, detail: low });
    for (const d of v?.dialogs ?? []) add({ kind: "native-dialog", key: `native-dialog:runtime:${d.fn}`, message: `the page called ${d.fn}("${d.message}") while loading; it was answered at once. Use an in-page dialog in the page's language and theme` });

    const texts = (await tab.evaluate<TextSeen[]>(call(textProbe))) ?? [];
    const formats = wrongFormats(texts, lang);
    for (const what of [...new Set(formats.map((f) => f.what))]) {
      const of = formats.filter((f) => f.what === what);
      add({ kind: "locale-format", key: `locale-format:${what}`, message: `${what} in the ${lang} page: ${of.slice(0, 3).map((f) => `"${f.sample}" in ${f.selector}`).join(", ")}${of.length > 3 ? ` and ${of.length - 3} more` : ""}${what === "a raw time zone name" ? " (show a place or an offset, not the identifier)" : " (format with the page's language: toLocaleString(lang === 'zh' ? 'zh-CN' : 'en'))"}`, detail: of.slice(0, 10) });
    }
    const md = rawMarkdown(texts);
    if (md.length) add({ kind: "raw-markdown", key: "raw-markdown", message: `Markdown shown as plain text: ${md.slice(0, 3).map((m) => `${m.selector} ("${m.sample.slice(0, 40)}", ${m.hits} marks)`).join(", ")}; render it or strip the marks`, detail: md.slice(0, 5) });
    const tc = once.perPath ? templateCopy(texts) : [];
    if (tc.length) add({ kind: "template-copy", key: "template-copy", message: `the package template's placeholder copy is still on the page: ${tc.slice(0, 3).map((t) => `"${t.sample}" in ${t.selector}`).join(", ")}`, detail: tc });

    const fields = (await tab.evaluate<ReturnType<typeof fieldProbe>>(call(fieldProbe))) ?? { clipped: [], dates: [] };
    for (const c of fields.clipped) add({ kind: "clipped", key: `clipped:${c.selector}`, message: `${c.selector} cuts off its ${c.what} ("${c.text}"): ${c.need} px of text in ${c.box} px at ${size.w} px`, detail: c });
    if (once.perPath && fields.dates.length) add({ kind: "native-date", key: "native-date", message: `native date/time inputs (${fields.dates.map((d) => `${d.selector} type=${d.type}`).slice(0, 5).join(", ")}${fields.dates.length > 5 ? ", ..." : ""}) show the browser's format and language, not the page's (12/15/2026, 08:42 AM inside a Chinese page): use a picker that follows the page's language`, detail: fields.dates });

    const metrics = await tab.s<{ cssContentSize: { width: number; height: number } }>("Page.getLayoutMetrics");
    const clip = { x: 0, y: 0, width: Math.min(Math.max(size.w, Math.ceil(metrics.cssContentSize.width)), 4000), height: Math.min(Math.max(size.h, Math.ceil(metrics.cssContentSize.height)), 16000), scale: 1 };
    const shot = await tab.s<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip }, 60_000);
    const file = join(dir, `${slugPath(path)}-${size.w}-${lang}-${theme}.png`);
    const bytes = await Bun.write(file, Buffer.from(shot.data, "base64"));

    // The probes below fetch the page's own files: their answers are not the page's requests.
    tab.quiet = true;
    if (once.perPath) {
      const scripts = (await tab.evaluate<ReturnType<typeof scriptProbe>>(call(scriptProbe), true)) ?? [];
      const hits = scripts.map((f) => ({ file: f.file, calls: findDialogCalls(f.text) })).filter((f) => f.calls.length);
      if (hits.length) add({ kind: "native-dialog", key: "native-dialog:static", message: `the page's scripts call the browser's own dialogs, which show in the browser's language and look: ${hits.map((h) => `${stable(h.file)}: ${[...new Set(h.calls.map((c) => c.fn))].map((fn) => `${fn}() x${h.calls.filter((c) => c.fn === fn).length}`).join(", ")} (line ${h.calls.slice(0, 3).map((c) => c.line).join(", ")})`).join("; ")}; use an in-page dialog`, detail: hits });
    }
    if (once.perRun) {
      const seen = await tab.evaluate<IconSeen>(call(iconProbe), true);
      const f = seen && judgeIcon(seen, ctx.packageApp);
      if (f) add(f);
    }

    if (once.perPathWidth) {
      const ip = await tab.evaluate<ReturnType<typeof inputProbe>>(call(inputProbe));
      const { small, ime } = ip ?? { small: [], ime: [] };
      if (mobile) for (const f of small) add({ kind: "input-zoom", key: `input-zoom:${f.selector}`, message: `${f.selector} has font-size ${f.fontSize} at ${size.w} px: under 16 px, iOS zooms the page when it is focused`, detail: f });
      if (ime.length) {
        tab.quiet = true; // from here on, every request is failed before it leaves and nothing counts as a finding of the page
        await tab.s("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
        for (let i = 0; i < ime.length; i++) {
          const before = tab.blocked;
          const res = await tab.evaluate<Awaited<ReturnType<typeof imeProbe>>>(call(imeProbe, i), true);
          if (!res) continue;
          const what = [res.changed ? "the field was emptied or replaced" : "", tab.blocked > before ? `${tab.blocked - before} request(s) started` : "", res.sends ? `${res.sends} WebSocket send(s)` : "", res.submits ? "a form was submitted" : ""].filter(Boolean);
          if (what.length) add({ kind: "ime-enter", key: `ime-enter:${ime[i]}`, message: `Enter while an input method composes in ${ime[i]} acted as a send (${what.join(", ")}); it must do nothing (docs/app-spec.md#pages-with-a-message-box rule 1)` });
        }
      }
    }
    await tab.close();
    if (once.langOrder) for (const f of await langOrder(ctx, base, path, size, theme)) add(f);
    return { path, width: size.w, height: size.h, lang, theme, url, screenshot: file, bytes, settled, ...(settled ? {} : { unsettled: tab.unsettled }), findings };
  } finally {
    await tab.close();
  }
}

/**
 * The language order of docs/i18n.md#apps, in a profile of its own: press the page's switch from zh
 * to EN and reload (the switch must keep a ?lang in the address in step, or the reload brings zh
 * back); then, with the other language saved under each `*.lang` key the page uses, ?lang=zh must
 * give a Chinese page and ?lang=en an English one (the hint beats the saved choice).
 */
async function langOrder(ctx: Ctx, base: string, path: string, size: Size, theme: string): Promise<Finding[]> {
  const out: Finding[] = [];
  const tab = await openTab(ctx, size, "zh", theme, () => {});
  tab.quiet = true;
  try {
    await tab.goto(comboUrl(base, path, "zh", theme));
    const start = await tab.evaluate<ReturnType<typeof langState>>(call(langState));
    if (!start?.lang.toLowerCase().startsWith("zh")) return out; // the lang finding of the combination already says the hint is not taken
    const pressed = await tab.evaluate<ReturnType<typeof pressLangSwitch>>(call(pressLangSwitch, "en"));
    if (!pressed) {
      out.push({ kind: "lang-switch", key: "lang-switch:none", message: `no visible language switch at ${size.w} px: no button, link or select reading 中 / EN, 中文 / English (docs/app-spec.md#app-pages rule 2)` });
      return out;
    }
    await Bun.sleep(300);
    const after = await tab.evaluate<ReturnType<typeof langState>>(call(langState));
    if (!after?.lang.toLowerCase().startsWith("en")) {
      out.push({ kind: "lang-switch", key: "lang-switch:no-effect", message: `pressing ${pressed} at ${size.w} px did not switch the page to English (<html lang="${after?.lang ?? ""}">)` });
      return out;
    }
    await tab.reload();
    const reloaded = await tab.evaluate<ReturnType<typeof langState>>(call(langState));
    if (!reloaded?.lang.toLowerCase().startsWith("en"))
      out.push({ kind: "lang-order", key: "lang-order:switch-reload", message: `after pressing ${pressed}, a reload shows the page in ${reloaded?.lang || "another language"} again: the address still says ?lang=${new URL(reloaded?.href ?? "http://x/").searchParams.get("lang") ?? "?"}. The switch must also set ?lang in the address (history.replaceState), docs/i18n.md#apps` });
    const keys = (reloaded?.keys ?? after.keys).filter((k) => isLangKey(k.key));
    if (!keys.length) return out;
    for (const want of ["zh", "en"] as const) {
      const other = want === "zh" ? "en" : "zh";
      await tab.evaluate(call(seedLang, keys.map((k) => ({ key: k.key, value: swapLang(k.value, other) }))));
      await tab.goto(comboUrl(base, path, want, theme));
      const got = await tab.evaluate<ReturnType<typeof langState>>(call(langState));
      if (!got?.lang.toLowerCase().startsWith(want))
        out.push({ kind: "lang-order", key: `lang-order:hint-${want}`, message: `with ${keys.map((k) => `${k.key}=${swapLang(k.value, other)}`).join(", ")} saved, ?lang=${want} opened a page in <html lang="${got?.lang ?? ""}">: the panel's ?lang hint must beat the saved choice (docs/i18n.md#apps)` });
    }
    return out;
  } finally {
    await tab.close();
  }
}

// ---------------------------------------------------------------- commands

/** The one-use URL of a ticket target: the URL itself, or what `space app open` / the command prints. */
async function ticketUrl(t: Target): Promise<string> {
  if (t.kind === "ticket") return t.url;
  if (t.kind === "url") throw new Error("not a ticket target");
  const r = t.kind === "app" ? await Bun.$`${t.space} app open ${t.app} ${t.mesh ? ["--mesh"] : []}`.nothrow().quiet() : await Bun.$`sh -c ${t.cmd}`.nothrow().quiet();
  const text = r.stdout.toString();
  const url = ticketFromOutput(text);
  const what = t.kind === "app" ? `${t.space} app open ${t.app}${t.mesh ? " --mesh" : ""}` : t.cmd;
  if (r.exitCode !== 0 || !url) throw new CannotRun(`${what} gave no URL (exit ${r.exitCode}): ${(r.stderr.toString() || text).trim().split("\n").slice(-2).join(" | ")}`);
  return url;
}

/** Opens a ticket in a profile of its own and returns the app's origin and the session cookie it set, for every combination's profile. */
async function signIn(ctx: Ctx, url: string): Promise<{ origin: string; cookies: CookieParam[] }> {
  const origin = new URL(url).origin;
  const { browserContextId } = await ctx.cdp.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true });
  try {
    const { targetId } = await ctx.cdp.send<{ targetId: string }>("Target.createTarget", { url, browserContextId });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await Bun.sleep(150);
      const { cookies } = await ctx.cdp.send<{ cookies: { name: string; value: string; domain: string; path: string; secure: boolean; httpOnly: boolean; sameSite?: string; expires: number; session: boolean }[] }>("Storage.getCookies", { browserContextId });
      const host = new URL(url).hostname;
      const mine = cookies.filter((c) => c.domain.replace(/^\./, "") === host);
      if (mine.length) {
        await ctx.cdp.send("Target.closeTarget", { targetId }).catch(() => {});
        return { origin, cookies: mine.map((c) => ({ name: c.name, value: c.value, url: origin, path: c.path, secure: c.secure, httpOnly: c.httpOnly, ...(c.sameSite ? { sameSite: c.sameSite } : {}), ...(c.session ? {} : { expires: c.expires }) })) };
      }
    }
    throw new CannotRun(`the ticket ${stable(url)} set no session cookie in 15 s: it may have expired (it lasts 30 s and works once) or been refused; ask for a new one`);
  } finally {
    await ctx.cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

export async function run(a: RunArgs, chrome: string): Promise<Report> {
  const out = resolve(a.out ?? mkdtempSync(join(tmpdir(), "verify-app-")));
  const dir = join(out, a.label);
  mkdirSync(dir, { recursive: true });
  const target = a.target ?? { kind: "url" };
  // Fetch the ticket before Chrome starts: it lasts 30 s.
  const ticket = target.kind === "url" ? undefined : await ticketUrl(target);
  const browser = await launch(chrome);
  const stop = () => void browser.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const version = await browser.cdp.send<{ userAgent: string }>("Browser.getVersion");
    const ctx: Ctx = { cdp: browser.cdp, userAgent: version.userAgent.replace("HeadlessChrome", "Chrome"), ignored: new Set(), cookies: [], packageApp: target.kind !== "url" };
    let base = a.url;
    if (ticket) {
      const session = await signIn(ctx, ticket);
      base = `${session.origin}/`;
      ctx.cookies = session.cookies;
    }
    const results: Combo[] = [];
    const startedAt = new Date().toISOString();
    const both = a.langs.some((l) => /^zh/i.test(l)) && a.langs.some((l) => /^en/i.test(l));
    for (const path of a.paths)
      for (const size of a.widths)
        for (const lang of a.langs)
          for (const theme of a.themes) {
            const perPathWidth = lang === a.langs[0] && theme === a.themes[0];
            const perPath = perPathWidth && size === a.widths[0];
            results.push(await runCombo(ctx, base, path, size, lang, theme, dir, { perPathWidth, perPath, perRun: perPath && path === a.paths[0], langOrder: perPathWidth && both }));
          }
    const report = shapeReport({ label: a.label, url: base, startedAt, chrome, dir, results, ignored: [...ctx.ignored] });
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

/** The text summary; it ends with a line saying so when the run is not a full acceptance run. */
export function table(r: Report): string {
  const lines = r.results.map((c) => `${c.findings.length ? "FAIL" : "ok  "}  ${c.path.padEnd(16)} ${String(c.width).padStart(4)}  ${c.lang.padEnd(5)} ${c.theme.padEnd(5)} ${c.findings.length} finding(s)${c.settled ? "" : ` (did not settle in 15 s${c.unsettled ? `: ${c.unsettled}` : ""})`}${c.findings.map((f) => `\n        - [${f.kind}] ${f.message}`).join("")}`);
  const cov = r.coverage;
  return [
    ...lines,
    "",
    `${r.ok ? "clean" : `${r.results.reduce((n, c) => n + c.findings.length, 0)} finding(s)`}; not checked: ${r.notChecked.length} rule(s), see report.json`,
    `ran ${cov.combinations} combination(s): widths ${cov.widths.join(",")} x ${cov.langs.join(",")} x ${cov.themes.join(",")}`,
    pathsLine(r),
    `screenshots and report: ${r.dir}`,
    ...(r.partial ? [`partial run: not a full acceptance run (missing ${cov.missing.join(", ")}; a full run is 375,1440 x zh,en x light,dark)`] : []),
  ].join("\n");
}

/** Which paths ran; with --path only the listed ones do, so a run without "/" says so. */
export function pathsLine(r: Pick<Report, "results">): string {
  const paths = [...new Set(r.results.map((c) => c.path))];
  return `paths: ${paths.join(" ")}${paths.includes("/") ? "" : " (/ itself was not checked: add --path / for it)"}`;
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
