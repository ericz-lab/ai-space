/**
 * The regression suite's case list (`cases.yaml` beside this file): its shape, and the checks that
 * keep a typo in it from turning into a case that passes by doing nothing. Pure: no browser, no
 * Server; `run.ts` executes what this returns, `cases.test.ts` checks the file.
 */
import { parseTarget, parseViewport } from "../control-space.ts";

/** Where an action points: a CSS selector, `text=…` (contains) / `text="…"` (exact), or `role=<role>[name="…"]` / `[name^="…"]`. */
export type Target = string;

/**
 * Devices the `viewport` step cannot name, for the rest of the case: what they say of themselves to the page.
 * `linux-phone` is the desktop client on a phone with Phosh, as measured there: its main pointer is a mouse's, it can be
 * touched, and its user agent is the client's.
 * `android-phone` is the Android client on a large phone whose web view is an old one: this Chrome without what the page
 * uses and Chromium 117 lacks (`OLD_VIEW`). It is still this Chrome, so the rest of that version is not tested by it.
 */
export const DEVICES = {
  "linux-phone": { width: 419, height: 936, scale: 2.5, touchPoints: 10, agent: "AISpaceDesktop/0.6.7 AISpaceLinux/0.6.7" },
  "android-phone": { width: 412, height: 915, scale: 2.625, touchPoints: 5, agent: "AISpaceMobile/0.6.8", finger: true, old: true },
} as const;

/** Runs before the page does: takes away `URL.canParse` and `field-sizing`, which came in Chromium 120 and 123. */
export const OLD_VIEW = `(() => {
  delete URL.canParse;
  const supports = CSS.supports.bind(CSS);
  CSS.supports = (...a) => !a.join(":").includes("field-sizing") && supports(...a);
  addEventListener("DOMContentLoaded", () => {
    const sheet = document.createElement("style");
    sheet.textContent = "* { field-sizing: fixed !important }";
    document.head.append(sheet);
  });
})();`;

export type Step =
  | { goto: string }
  | { click: Target }
  | { type: { into: Target; text: string } }
  | { press: string }
  | { select: { in: Target; option: string } }
  | { see: Target }
  | { gone: Target }
  | { text: string }
  | { noText: string }
  | { js: string }
  | { api: { path: string; method?: string; body?: unknown; status?: number; has?: string } }
  | { viewport: number | string }
  | { device: keyof typeof DEVICES }
  | { safeArea: { top?: number; bottom?: number } }
  | { reload: true }
  | { shot: string };

export type Case = {
  id: string;
  title: string;
  /** Areas it covers, for `--only` (`bun run e2e --only chat`). */
  tags: string[];
  steps: Step[];
  /** Console errors or failed requests (method, URL and status as one line) this case expects: regular expressions. */
  allow?: string[];
  /** Per-step wait, ms (default 10 000). */
  timeout?: number;
  /** Installed packages it needs, by name, each the page of `listener/`: such cases share a Server of their own. */
  apps?: string[];
  /** The Space can dictate: the case runs on a Server of its own with the stand-in speech server (`speech.ts`). */
  speech?: boolean;
  /** Another computer is connected: the case runs on a Server with a second one, `mac`, as its peer. */
  peer?: boolean;
};

export const STEP_KINDS = ["goto", "click", "type", "press", "select", "see", "gone", "text", "noText", "js", "api", "viewport", "device", "safeArea", "reload", "shot"] as const;

const ID = /^[a-z0-9][a-z0-9-]*$/;

/** Throws when a target is not one of the three forms control-space reads. */
export function checkTarget(t: unknown, where: string): asserts t is string {
  if (typeof t !== "string" || !t.trim()) throw new Error(`${where}: a target must be a non-empty string`);
  try {
    parseTarget(t);
  } catch (e) {
    throw new Error(`${where}: ${(e as Error).message}`);
  }
}

function checkStep(s: unknown, where: string): Step {
  if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error(`${where}: a step is a mapping with one key`);
  const keys = Object.keys(s);
  if (keys.length !== 1) throw new Error(`${where}: a step has exactly one key, not ${keys.join(", ") || "none"}`);
  const kind = keys[0]!;
  const v = (s as Record<string, unknown>)[kind];
  if (!(STEP_KINDS as readonly string[]).includes(kind)) throw new Error(`${where}: unknown step "${kind}" (known: ${STEP_KINDS.join(", ")})`);
  const str = () => {
    if (typeof v !== "string" || !v) throw new Error(`${where}: ${kind} needs a string`);
  };
  switch (kind) {
    case "goto":
      str();
      if (!/^[/#]/.test(v as string)) throw new Error(`${where}: goto takes a path (/…) or a panel link (#…) on the Server`);
      break;
    case "click":
    case "see":
    case "gone":
      checkTarget(v, `${where} ${kind}`);
      break;
    case "type": {
      const o = v as { into?: unknown; text?: unknown };
      checkTarget(o?.into, `${where} type.into`);
      if (typeof o.text !== "string") throw new Error(`${where}: type needs text`);
      break;
    }
    case "select": {
      const o = v as { in?: unknown; option?: unknown };
      checkTarget(o?.in, `${where} select.in`);
      if (typeof o.option !== "string" || !o.option) throw new Error(`${where}: select needs the option's text`);
      break;
    }
    case "press":
    case "text":
    case "noText":
    case "js":
    case "shot":
      str();
      break;
    case "api": {
      const o = v as { path?: unknown; status?: unknown; method?: unknown };
      if (typeof o?.path !== "string" || !o.path.startsWith("/")) throw new Error(`${where}: api needs a path starting with /`);
      if (o.status !== undefined && typeof o.status !== "number") throw new Error(`${where}: api.status is a number`);
      if (o.method !== undefined && typeof o.method !== "string") throw new Error(`${where}: api.method is a string`);
      break;
    }
    case "viewport":
      try {
        parseViewport(String(v));
      } catch (e) {
        throw new Error(`${where}: ${(e as Error).message}`);
      }
      break;
    case "device":
      if (typeof v !== "string" || !Object.hasOwn(DEVICES, v)) throw new Error(`${where}: device is one of ${Object.keys(DEVICES).join(", ")}`);
      break;
    case "safeArea": {
      const o = v as { top?: unknown; bottom?: unknown } | null;
      const px = (n: unknown) => n === undefined || (typeof n === "number" && n >= 0);
      if (!o || typeof o !== "object" || !Object.keys(o).length || Object.keys(o).some((k) => k !== "top" && k !== "bottom") || !px(o.top) || !px(o.bottom)) throw new Error(`${where}: safeArea takes top and bottom in pixels`);
      break;
    }
    case "reload":
      if (v !== true) throw new Error(`${where}: reload: true`);
      break;
  }
  return s as Step;
}

export type Suite = { allow: string[]; cases: Case[] };

/** A parsed `cases.yaml`, checked: the suite-wide `allow` and the cases; throws naming the first problem. */
export function parseSuite(doc: unknown): Suite {
  const allow = (doc as { allow?: unknown })?.allow ?? [];
  if (!Array.isArray(allow) || allow.some((a) => typeof a !== "string")) throw new Error("cases.yaml: `allow` is a list of patterns");
  for (const a of allow) new RegExp(a);
  return { allow, cases: parseCases((doc as { cases?: unknown })?.cases) };
}

function parseCases(list: unknown): Case[] {
  if (!Array.isArray(list) || list.length === 0) throw new Error("cases.yaml: `cases` must be a non-empty list");
  const seen = new Set<string>();
  return list.map((c, i) => {
    const o = c as Partial<Case>;
    const where = `case ${i + 1}${o?.id ? ` (${o.id})` : ""}`;
    if (typeof o?.id !== "string" || !ID.test(o.id)) throw new Error(`${where}: id must be lower-case words joined by -`);
    if (seen.has(o.id)) throw new Error(`${where}: duplicate id`);
    seen.add(o.id);
    if (typeof o.title !== "string" || !o.title) throw new Error(`${where}: title is required`);
    if (!Array.isArray(o.tags) || o.tags.some((t) => typeof t !== "string")) throw new Error(`${where}: tags is a list of words`);
    if (!Array.isArray(o.steps) || o.steps.length === 0) throw new Error(`${where}: steps must be a non-empty list`);
    if (o.allow !== undefined && (!Array.isArray(o.allow) || o.allow.some((a) => typeof a !== "string"))) throw new Error(`${where}: allow is a list of patterns`);
    for (const a of o.allow ?? []) new RegExp(a);
    if (o.timeout !== undefined && (typeof o.timeout !== "number" || o.timeout <= 0)) throw new Error(`${where}: timeout is ms`);
    if (o.apps !== undefined && (!Array.isArray(o.apps) || o.apps.some((a) => typeof a !== "string" || !ID.test(a)))) throw new Error(`${where}: apps is a list of names`);
    if (o.speech !== undefined && (o.speech !== true || o.apps)) throw new Error(`${where}: speech: true, and not together with apps`);
    if (o.peer !== undefined && (o.peer !== true || o.apps || o.speech)) throw new Error(`${where}: peer: true, and not together with apps or speech`);
    // A case must check something, not only act.
    const steps = o.steps.map((s, j) => checkStep(s, `${where} step ${j + 1}`));
    if (!steps.some((s) => "see" in s || "gone" in s || "text" in s || "noText" in s || "js" in s || "api" in s)) throw new Error(`${where}: no step checks anything (see, gone, text, noText, js, api)`);
    return { id: o.id, title: o.title, tags: o.tags, steps, ...(o.allow ? { allow: o.allow } : {}), ...(o.timeout ? { timeout: o.timeout } : {}), ...(o.apps ? { apps: o.apps } : {}), ...(o.speech ? { speech: true } : {}), ...(o.peer ? { peer: true } : {}) };
  });
}

/** The cases `--only` picks: each word matches an id or a tag (exact) or a part of an id. */
export function selectCases(cases: Case[], only: string[]): Case[] {
  if (!only.length) return cases;
  return cases.filter((c) => only.some((w) => c.tags.includes(w) || c.id === w || c.id.includes(w)));
}

/** A step as one short line for the report. */
export function describeStep(s: Step): string {
  const [k, v] = Object.entries(s)[0]!;
  const val = typeof v === "string" ? v : JSON.stringify(v);
  return `${k} ${val.length > 90 ? `${val.slice(0, 90)}…` : val}`;
}
