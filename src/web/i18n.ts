import { createContext, useContext, useMemo } from "react";

import { LANGS, MESSAGES, translate, type Key, type Lang, type Vars } from "./messages.ts";
import { stored } from "./storage.ts";

export { LANGS, LOCALE, MESSAGES, translate, type Key, type Lang, type Vars } from "./messages.ts";

/**
 * The panel's language in React (see docs/i18n.md); the dictionaries live in messages.ts. Manifest
 * text (app, agent and widget titles) is chosen with `localized` from the `i18n` field the API sends
 * next to the plain field, also in a language the panel has no dictionary for.
 */

export const STORAGE_KEY = "panel-lang";

const isLang = (s: unknown): s is Lang => LANGS.some((l) => l.code === s);
const primary = (tag: string) => tag.split("-")[0]?.toLowerCase() ?? "";

/** The first of the browser's languages the panel has a dictionary for; English otherwise. */
export function detectLang(tags: readonly string[]): Lang {
  for (const tag of tags) {
    const p = primary(tag);
    if (isLang(p)) return p;
  }
  return "en";
}

/** The browser's languages, in its order; none without a browser (tests, server-side rendering). */
function browserTags(): readonly string[] {
  if (typeof navigator === "undefined") return [];
  return navigator.languages?.length ? navigator.languages : navigator.language ? [navigator.language] : [];
}

/** The saved preference, else the browser's languages. Works without localStorage. */
export function loadLang(): Lang {
  const saved = stored.get(STORAGE_KEY);
  if (isLang(saved)) return saved;
  return detectLang(browserTags());
}

export function saveLang(lang: Lang): void {
  stored.set(STORAGE_KEY, lang);
}

/** Translations the API sends next to a plain `title` / `description`, by language tag. */
export type I18n = Record<string, { title?: string; description?: string }>;

/**
 * The language tags manifest text is looked up by, in order (docs/i18n.md#choosing-the-language). A
 * language the reader pinned in Settings is the only one. Otherwise the panel's language came from the
 * browser's: its tags up to and including the first one the panel has a dictionary for, so a French
 * browser sees an app's `i18n.fr` text around English panel strings; when none has a dictionary, the
 * panel's language (English) last. A `lang` the browser's tags do not lead to is used alone.
 */
export function manifestTags(lang: Lang, pinned: boolean, browser: readonly string[]): string[] {
  if (pinned || detectLang(browser) !== lang) return [lang];
  const known = browser.findIndex((tag) => isLang(primary(tag)));
  return known === -1 ? [...browser, lang] : browser.slice(0, known + 1);
}

/**
 * Manifest text in the first of `tags` it has: per tag, the `i18n` entry for that tag, else the one for
 * its primary tag, else one whose primary tag matches (`zh-Hant` for `zh`, `fr` for `fr-CA`); after
 * the last tag, the plain field.
 */
export function localizedIn<T extends { title: string; description?: string; i18n?: I18n }>(tags: readonly string[], x: T): { title: string; description?: string } {
  const i18n = x.i18n ?? {};
  let entry: I18n[string] | undefined;
  for (const tag of tags) {
    const p = primary(tag);
    entry = i18n[tag] ?? i18n[p] ?? Object.entries(i18n).find(([t]) => primary(t) === p)?.[1];
    if (entry) break;
  }
  const description = entry?.description ?? x.description;
  return { title: entry?.title ?? x.title, ...(description !== undefined ? { description } : {}) };
}

/**
 * Manifest text for a reader whose panel is in `lang`: `localizedIn` over `manifestTags`, from the saved
 * preference and the browser's languages as they are now (neither: `lang` alone).
 */
export function localized<T extends { title: string; description?: string; i18n?: I18n }>(lang: Lang, x: T): { title: string; description?: string } {
  return localizedIn(manifestTags(lang, isLang(stored.get(STORAGE_KEY)), browserTags()), x);
}

/**
 * Everything a search should find a manifest entry by, whatever language the panel is in: the plain
 * title and description and every translation of them. A reader who knows an app by its English name
 * finds it from a Chinese panel and the other way round.
 */
export function searchText(x: { title: string; description?: string; i18n?: I18n }): string {
  const texts = [x.title, x.description, ...Object.values(x.i18n ?? {}).flatMap((e) => [e.title, e.description])];
  return [...new Set(texts.filter(Boolean))].join(" ");
}

/** Panel strings in every language, each once and whole. */
export function keyTexts(...keys: Key[]): string[] {
  return [...new Set(keys.flatMap((key) => LANGS.map(({ code }) => MESSAGES[code][key])))];
}

/** A panel string in every language, for searching the panel's own entries the same way. */
export function searchKeyText(...keys: Key[]): string {
  return keyTexts(...keys).join(" ");
}

/**
 * An app URL with the `{lang}` placeholder filled (app-spec.md: an app opts in to the panel's language
 * by putting it in its `url` query). `%7Blang%7D` is the same placeholder after URL normalisation.
 */
export function withLang(url: string, lang: Lang): string {
  return url.replaceAll("{lang}", lang).replaceAll("%7Blang%7D", lang);
}

export const LangContext = createContext<Lang>("en");

/** The current language and a bound `t`. Components re-render when the provider's value changes. */
export function useLang() {
  const lang = useContext(LangContext);
  return useMemo(() => ({ lang, t: (key: Key, vars?: Vars) => translate(lang, key, vars) }), [lang]);
}
