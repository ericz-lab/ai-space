import { join } from "node:path";
import type { BunPlugin } from "bun";
import { MESSAGES } from "../messages.ts";
import { panelChatCss } from "./panel-css.ts";

/**
 * The assistant widget's two scripts (docs/assistant.md#the-widget), bundled with Bun at boot like
 * the feedback button: `loader` is `/_space/assistant.js`, the small script every app page loads
 * (the dock action, `window.SpaceAssistant`); `main` is `/_space/assistant/main.js`, fetched on the
 * first open: the drawer, the conversation and the panel's reply components with React.
 *
 * `main` carries the panel's chat styles taken from `styles.css` (panel-css.ts) and only the panel
 * strings its components read (`MESSAGE_PREFIXES`), not the whole dictionary. Cached for the life
 * of the process; `dev` rebuilds on every request.
 */

export type AssistantBundleName = "loader" | "main";
export type AssistantBundle = { js: string; etag: string };

const ENTRIES: Record<AssistantBundleName, string> = { loader: "loader.ts", main: "main.ts" };

/** The panel strings the reused components read: their key families, and one key of another. */
export const MESSAGE_PREFIXES = ["chat.", "dlg.", "full.", "race.", "time.", "orders.ago.", "modelTier.", "develop.t.allowSession"];

/** One builder for both bundles: `build("loader")`, `build("main")`. */
export function buildAssistantScript(opts: { dev?: boolean } = {}): (name: AssistantBundleName) => Promise<AssistantBundle> {
  const cached = new Map<AssistantBundleName, Promise<AssistantBundle>>();
  return (name) => {
    const hit = cached.get(name);
    if (!opts.dev && hit) return hit;
    const built = bundle(name).catch((e) => {
      cached.delete(name);
      throw e;
    });
    cached.set(name, built);
    return built;
  };
}

/** `messages.ts` with only the keys `MESSAGE_PREFIXES` names, in both languages. */
export function messagesSubset(): string {
  const keep = (k: string) => MESSAGE_PREFIXES.some((p) => k === p || k.startsWith(p));
  const pick = (dict: Record<string, string>) => Object.fromEntries(Object.entries(dict).filter(([k]) => keep(k)));
  return `export const LANGS = [{ code: "en", label: "English" }, { code: "zh", label: "中文" }];
export const LOCALE = { en: "en", zh: "zh-CN" };
const en = ${JSON.stringify(pick(MESSAGES.en))};
const zh = ${JSON.stringify(pick(MESSAGES.zh))};
export const MESSAGES = { en, zh };
export function translate(lang, key, vars) {
  const text = MESSAGES[lang]?.[key] ?? en[key] ?? key;
  return vars ? text.replace(/\\{(\\w+)\\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : text;
}
`;
}

const trimPanel: BunPlugin = {
  name: "assistant-panel-parts",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]web[\\/]messages\.ts$/ }, () => ({ contents: messagesSubset(), loader: "js" }));
  },
};

async function bundle(name: AssistantBundleName): Promise<AssistantBundle> {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, ENTRIES[name])],
    target: "browser",
    format: "iife",
    minify: process.env.SPACE_DEV !== "1",
    loader: { ".css": "text" },
    define: {
      "process.env.NODE_ENV": JSON.stringify(process.env.SPACE_DEV === "1" ? "development" : "production"),
      // The panel's chat rules for main's shadow root (virtual.d.ts); the loader names none.
      __SPACE_PANEL_CSS__: JSON.stringify(name === "main" ? panelChatCss(await Bun.file(join(import.meta.dir, "..", "styles.css")).text()) : ""),
    },
    plugins: name === "main" ? [trimPanel] : [],
  });
  if (!result.success) throw new Error(`assistant ${name} script build failed: ${result.logs.map((l) => l.message).join("; ")}`);
  const js = await result.outputs[0]!.text();
  return { js, etag: `"${Bun.hash(js).toString(16)}"` };
}
