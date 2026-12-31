/**
 * `--drive=phone` (with `--phone --size=419x936`): the client on a Linux phone, by finger
 * (docs/electron-desktop.md#on-a-linux-phone): no bar anywhere, and each thing the bar had is done from
 * where it is now. `phone-not` is the same window on a Linux computer, which keeps its bar.
 */
import { CLIENT_SECTIONS } from "../../shared/client-settings.ts";
import { type DriveDeps, type Found, personClick, shellOf, sleep } from "./helpers.ts";
import type { Space } from "../spaces.ts";

export async function drivePhone(d: DriveDeps, name: string, sp: Space): Promise<Found> {
  const { hub, views, openKey, go } = d;
  const { page, js, until, at, ownTab, hash } = shellOf(d, sp);
  const own = d.win()!.webContents;
  /** In the window's own page: the head, the sheet. */
  const win = <T>(code: string) => own.executeJavaScript(code) as Promise<T>;
  const out: string[] = [];
  let ok = true;
  const check = (what: string, yes: boolean, more: unknown = "") => {
    ok &&= yes;
    out.push(`${what} ${yes ? "ok" : `FAILED ${String(more)}`}`);
  };
  const bar = () => win<string[]>("[...document.querySelectorAll('.dk-bar button')].map((b) => b.getAttribute('aria-label') ?? b.innerText.trim())");
  await until(async () => (await js("!!document.querySelector('main textarea')")) === true);

  if (name === "phone-not") {
    const names = await bar();
    check("the bar with its three buttons", names.length > 3 && (await win("document.querySelectorAll('.dk-wincontrols button').length")) === 3, names);
    check("no phone's head", (await win("document.querySelectorAll('.dk-phone-head, .dk-sheet').length")) === 0);
    check("no row to a sheet", (await js("!document.querySelector('.sh-rail-foot a[href=\"aispace://spaces\"]')")) === true);
    check("the window has a least size", d.win()!.getMinimumSize()[0]! > 480, d.win()!.getMinimumSize());
    return { ok, detail: out.join("; ") };
  }

  const bare = async (where: string) => check(`no bar on ${where}`, (await win("document.querySelectorAll('.dk-bar, .dk-wincontrols').length")) === 0);
  const head = () => win<string>("document.querySelector('.dk-phone-head')?.innerText.trim() ?? ''");
  const press = (find: string) => personClick(own, find);
  /** A row, a key or a button of the sheet, by its words. */
  const inSheet = (words: string) => press(`[...document.querySelectorAll('.dk-sheet.up button')].find((b) => (b.getAttribute('aria-label') ?? b.innerText).includes(${JSON.stringify(words)}))`);
  const sheetUp = () => until(async () => (await win("!!document.querySelector('.dk-sheet.up') && document.getAnimations().every((a) => !a.animationName?.startsWith('dk-sheet') || a.playState !== 'running')")) === true && views.pictured);
  const sheetGone = () => until(async () => (await win("!document.querySelector('.dk-sheet')")) === true && !views.pictured);
  const words = () => win<string>("document.querySelector('.dk-sheet')?.innerText ?? ''");
  const { t } = d;

  check("the page has the whole window", await until(async () => JSON.stringify(d.win()!.getContentSize()) === JSON.stringify(await js("[innerWidth, innerHeight]"))), await js("[innerWidth, innerHeight]"));
  await bare("the start");
  check("no head of the client's over it", (await head()) === "", await head());
  check("the window may be as narrow as the screen", d.win()!.getMinimumSize().every((n) => n === 0), d.win()!.getMinimumSize());
  check("a finger, and nothing hovers", (await js("matchMedia('(pointer: coarse) and (hover: none)').matches && !matchMedia('(any-hover: hover)').matches")) === true);

  // From the drawer's foot.
  const openSheet = async () => {
    // The drawer stays open under the sheet.
    if ((await js("!!document.querySelector('.sh-drawer')")) !== true) await personClick(page(), "document.querySelector('.sh-bar button')");
    await until(async () => (await js("!!document.querySelector('.sh-drawer .sh-rail-foot a')")) === true);
    await sleep(200);
    await personClick(page(), "document.querySelector('.sh-rail-foot a[href=\"aispace://spaces\"]')");
    return sheetUp();
  };
  check("the sheet from the drawer", await openSheet(), await js("document.querySelector('.sh-rail-foot')?.innerText"));
  check("every Space in it", await words().then((w) => hub.get().connections.every((c) => w.includes(c.name))), await words());
  const small = await win<string[]>("[...document.querySelectorAll('.dk-sheet button')].filter((b) => { const r = b.getBoundingClientRect(); return r.height < 44 || r.right > innerWidth || r.bottom > innerHeight; }).map((b) => b.innerText)");
  check("all of it for a finger, inside the screen", small.length === 0, small);
  await press("document.querySelector('.dk-sheet')");
  check("a press beside it closes it", await sheetGone());

  // The client's settings, without what only a computer runs.
  check("again", await openSheet(), `${hub.get().sheet} ${views.pictured} ${await js("(() => { const a = document.querySelector('.sh-drawer .sh-rail-foot a[href=\"aispace://spaces\"]'); const r = a?.getBoundingClientRect(); return r ? [r.x, r.y, document.elementFromPoint(r.x + 10, r.y + 10)?.outerHTML.slice(0, 100)].join() : 'no drawer'; })()")}`);
  await inSheet(t("phoneSettings"));
  check("the client's settings in the page", (await at(/^\/settings\/client/)) && (await sheetGone()), hash());
  await until(async () => ((await js("document.querySelectorAll('.setnav [data-section^=\"client:\"]').length")) as number) > 0);
  const listed = (await js("[...document.querySelectorAll('.setnav [data-section^=\"client:\"]')].map((e) => e.dataset.section.slice(7))")) as string[];
  check("a phone's sections", listed.join() === "connections,local-space,downloads,notifications,general" && listed.length < CLIENT_SECTIONS.length, listed);
  await bare("the settings");

  // An app's own tab.
  await ownTab("ledger");
  await until(async () => (await head()) !== "");
  check("an app's tab is named, with a way back", (await head()).startsWith("Ledger") && (await win("!!document.querySelector('.dk-phone-head button')")) === true, await head());
  await bare("an app's tab");
  await press("document.querySelectorAll('.dk-phone-head button')[1]");
  check("its sheet", (await sheetUp()) && (await words()).includes(t("closeTab")), await words());
  const loaded = views.tab(sp.conn.id, "app:ledger")!.view.webContents;
  let again = false;
  loaded.once("did-start-loading", () => (again = true));
  await inSheet(t("reload"));
  check("Reload", (await until(() => again)) && (await sheetGone()));
  await until(() => !loaded.isLoading());
  const before = d.sentToBrowser.length;
  await press("document.querySelectorAll('.dk-phone-head button')[1]");
  await sheetUp();
  await inSheet(t("phoneBrowser"));
  check("the browser", await until(() => d.sentToBrowser.length > before));
  await sheetGone();
  await press("document.querySelector('.dk-phone-head button')");
  check("back in the Space, the tab kept", (await until(() => hub.get().route === "/")) && hub.get().tabs.length === 1, hub.get().route);
  await bare("the Space beside an open tab");
  check("the open tab in the sheet", (await openSheet()) && (await words()).includes("Ledger"), await words());
  await inSheet("Ledger");
  check("and back to it", await until(() => hub.get().route.startsWith("/app/")), hub.get().route);
  await sheetGone();
  await press("document.querySelectorAll('.dk-phone-head button')[1]");
  await sheetUp();
  await inSheet(t("closeTab"));
  check("Close", (await until(() => hub.get().tabs.length === 0 && hub.get().route === "/")) && (await sheetGone()), hub.get().route);

  // An app inside the page has the page's own head and drawer.
  openKey("app:notes");
  check("an app inside", await at("/app/notes"), hash());
  await bare("an app inside");
  go("/");

  // Another Space, one that is not there: its name says so and leads to the others.
  const other = hub.get().connections.find((c) => c.id !== sp.conn.id);
  if (other) {
    await openSheet();
    await inSheet(other.name);
    check("another Space", await until(() => hub.get().selected === other.id), hub.get().selected);
    check("named while it does not answer", await until(async () => (await head()).includes(other.name)), await head());
    await bare("a Space out of reach");
    await press("document.querySelector('.dk-phone-space')");
    await until(async () => (await win("!!document.querySelector('.dk-sheet.up')")) === true);
    await inSheet(sp.conn.name);
    check("and back", (await until(() => hub.get().selected === sp.conn.id)) && (await until(async () => (await head()) === "")), await head());
  }
  await sleep(400);
  return { ok, detail: out.join("; ") };
}
