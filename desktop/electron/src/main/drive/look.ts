/**
 * The `theme` and `language` flows (`--drive=theme|language`, dev/screenshots.ts): a choice made in the shell's
 * Settings is the client's too, one made in the client reaches the page at once, in the same document
 * (a reload would show as a flash), and both stay after a reload.
 */
import { nativeTheme } from "electron";
import type { Space } from "../spaces.ts";
import { type DriveDeps, type Found, shellOf, sleep } from "./helpers.ts";

/** A select of the page set as the keyboard does it: a mouse would open the system's own menu, which a hidden run cannot close. */
const choose = (find: string, value: string) => `(() => { const s = ${find}; s.focus(); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(value)}); s.dispatchEvent(new Event('change', { bubbles: true })); })()`;
/** The person's own choice, not the Space's for everyone, whose first option is "each their own" (no value). */
const select = (options: string[]) => `[...document.querySelectorAll('.setbody select.setselect')].find((s) => s.options[0].value && ${JSON.stringify(options)}.every((v) => [...s.options].some((o) => o.value === v)))`;

function notes() {
  const out: string[] = [];
  let ok = true;
  return {
    check(what: string, yes: boolean, more: string) {
      ok &&= yes;
      out.push(`${what}: ${more}${yes ? "" : " FAILED"}`);
    },
    found: (): Found => ({ ok, detail: out.join("; ") }),
  };
}

export async function driveTheme(d: DriveDeps, sp: Space): Promise<Found> {
  const { ctx, runCommand, settings } = d;
  const { js, at, until, ownTab } = shellOf(d, sp);
  const { check, found } = notes();
  type Look = { theme: string; bg: string; accent: string };
  const read = "JSON.stringify({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(), accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() })";
  const look = async () => ({ page: JSON.parse(String(await js(read))) as Look, window: JSON.parse(String(await d.win()!.webContents.executeJavaScript(read))) as Look });
  const same = (l: Awaited<ReturnType<typeof look>>) => JSON.stringify(l.page) === JSON.stringify(l.window);
  const settled = async (ok: (l: Awaited<ReturnType<typeof look>>) => boolean) => {
    await until(async () => same(await look()) && ok(await look()), 4000);
    const l = await look();
    return { l, fine: same(l) && ok(l), text: `page ${l.page.theme} ${l.page.bg} ${l.page.accent}, window ${l.window.theme} ${l.window.bg} ${l.window.accent}` };
  };
  // With a tab beside the shell the window has its bar, which wears the theme.
  await ownTab("notes");
  d.go("/");
  const bar = async () => String(await d.win()!.webContents.executeJavaScript("getComputedStyle(document.querySelector('.dk-bar')).backgroundColor"));
  const before = await settled((l) => l.page.theme === "light");
  const lightBar = await bar();
  check("at first", before.fine, before.text);
  runCommand("space-settings");
  await at(/^\/settings/);
  await js("document.querySelector('.setnav [data-section=appearance]').click()");
  await at("/settings/appearance");
  await until(async () => (await js(`!!${select(["system", "light", "dark"])}`)) === true);
  await js(choose(select(["system", "light", "dark"]), "dark"));
  const dark = await settled((l) => l.page.theme === "dark");
  await until(async () => (await bar()) !== lightBar, 2000);
  check("Dark in Settings", dark.fine && settings().appearance === "dark" && nativeTheme.shouldUseDarkColors && (await bar()) !== lightBar, `${dark.text}, bar ${lightBar} → ${await bar()}, client ${settings().appearance}, system scheme ${nativeTheme.shouldUseDarkColors ? "dark" : "light"}`);
  await js(choose(select(["warm"]), "warm"));
  await sleep(500);
  await js("[...document.querySelectorAll('.setbtns .btn2.primary')].pop()?.click()");
  const warm = await settled((l) => l.page.bg !== dark.l.page.bg);
  check("the theme Warm saved", warm.fine, warm.text);
  await ctx.settings.set({ appearance: "light" });
  const light = await settled((l) => l.page.theme === "light");
  const stored = String(await js("JSON.parse(localStorage.getItem('panel-appearance')).mode"));
  check("Light in the client", light.fine && stored === "light" && light.l.page.bg !== before.l.page.bg, `${light.text}, saved ${stored}`);
  runCommand("reload");
  await sleep(1500);
  await until(async () => (await js("!!document.querySelector('.sh-sheet')")) === true);
  const again = await settled((l) => l.page.theme === "light");
  check("loaded again", again.fine && again.l.page.bg === light.l.page.bg, again.text);
  return found();
}

export async function driveLanguage(d: DriveDeps, sp: Space): Promise<Found> {
  const { ctx, runCommand, settings, lang } = d;
  const { js, at, until } = shellOf(d, sp);
  const { check, found } = notes();
  const html = { zh: "zh-CN", en: "en" } as const;
  const field = select(["en", "zh"]);
  const pick = (value: string) => js(choose(field, value));
  const read = async () => JSON.parse(String(await js(`JSON.stringify({ doc: performance.timeOrigin, html: document.documentElement.lang, select: ${field}?.value ?? null })`))) as { doc: number; html: string; select: string | null };
  const start = d.savedLanguage();
  await until(async () => (await read()).html === html[lang()], 3000);
  const first = await read();
  check(`started on ${start}`, settings().language === start && first.html === html[lang()], `page ${first.html}, client ${settings().language}`);
  runCommand("space-settings");
  await at(/^\/settings/);
  await js("document.querySelector('.setnav [data-section=general]').click()");
  await until(async () => (await read()).select !== null);
  const { doc } = await read();
  const takes = async (what: string, to: "en" | "zh") => {
    await until(async () => lang() === to && (await read()).html === html[to], 3000);
    // And stays there.
    await sleep(500);
    const now = await read();
    check(what, now.html === html[to] && now.select === to && lang() === to && now.doc === doc, `page ${now.html} (select ${now.select}), client ${lang()}, same document ${now.doc === doc}`);
  };
  for (const to of ["en", "zh", "en", "zh"] as const) {
    await pick(to);
    await takes(to, to);
  }
  // Two picks close together end on the last one.
  void pick("en");
  await pick("zh");
  await takes("en then zh at once", "zh");
  await ctx.settings.set({ language: "en" });
  await takes("en in the client", "en");
  await pick("zh");
  await takes("zh once more", "zh");
  runCommand("reload");
  await sleep(1500);
  await until(async () => (await js("!!document.querySelector('.sh-sheet')")) === true);
  const again = await read();
  check("loaded again", again.html === html.zh && lang() === "zh" && again.doc !== doc, `page ${again.html}, client ${lang()}, another document ${again.doc !== doc}`);
  return found();
}
