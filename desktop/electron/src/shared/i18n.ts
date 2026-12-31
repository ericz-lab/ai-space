/**
 * The client's words in English and Chinese, one table merged from three sources:
 *
 * - core's table (src/core/i18n.ts), the base words that need neither Electron nor a DOM;
 * - the client's own (strings/client.ts), for the window, the menus and the tray;
 * - each feature's own file under strings/, listed in `FEATURE_STRINGS` (one line per feature).
 *
 * A key of a later table wins over core's. The language follows the system's preferred languages
 * unless Settings or `--lang` names one (`pickLang`). Manifest text (app and agent titles) comes
 * through core's `pickText` in the same language.
 */
import { type Key as CoreKey, type Lang, detectLang, translate as coreTranslate } from "../core/i18n.ts";
import * as browser from "./strings/browser.ts";
import * as client from "./strings/client.ts";
import * as deskPet from "./strings/desk-pet.ts";
import * as downloads from "./strings/downloads.ts";
import * as floatingBall from "./strings/floating-ball.ts";
import * as leave from "./strings/leave.ts";
import * as liveDesk from "./strings/livedesk.ts";
import * as localSpace from "./strings/local-space.ts";
import * as mic from "../../../../src/web/shell/strings/mic.ts";
import * as notifications from "./strings/notifications.ts";
import * as pairing from "./strings/pairing.ts";
import * as permissionHelper from "./strings/permission-helper.ts";
import * as quickChat from "./strings/quick-chat.ts";
import * as quickOrder from "./strings/quick-order.ts";
import * as shotEditor from "./strings/shot-editor.ts";
import * as tray from "./strings/tray.ts";
import * as update from "./strings/update.ts";
import * as voice from "./strings/voice.ts";

export type { Lang };

/** Each feature's words: `import * as <name> from "./strings/<name>.ts"` above and one entry here. */
const FEATURE_STRINGS = [client, browser, quickChat, quickOrder, shotEditor, notifications, downloads, tray, voice, liveDesk, floatingBall, deskPet, localSpace, pairing, permissionHelper, mic, update, leave] as const;

type TableKey = (typeof FEATURE_STRINGS)[number] extends infer T ? (T extends { en: infer E } ? keyof E : never) : never;
export type Key = CoreKey | TableKey;
export type Vars = Record<string, string | number>;

const merged: Record<Lang, Partial<Record<string, string>>> = { en: {}, zh: {} };
for (const table of FEATURE_STRINGS) {
  Object.assign(merged.en, table.en);
  Object.assign(merged.zh, table.zh);
}

const fill = (text: string, vars: Vars) => text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));

export function t(lang: Lang, key: Key, vars: Vars = {}): string {
  const own = merged[lang][key as string];
  if (own !== undefined) return fill(own, vars);
  return coreTranslate(lang, key as CoreKey, vars);
}

/** A phone is no "computer" to the person who holds it. Another computer, or the Space's, stays one. */
export const phoneWords = (text: string) => text.replace(/\b([Tt]his) (c|C)omputer/g, (_m, a: string, c: string) => `${a} ${c === "C" ? "P" : "p"}hone`).replaceAll("这台电脑", "这台手机");

/** The UI language from the preferred languages: Chinese when the first known one is, else English. */
export const pickLang = (languages: readonly string[]): Lang => detectLang(languages);

/** Every key of the merged tables, for the completeness test. */
export const tableKeys = (lang: Lang) => Object.keys(merged[lang]);
