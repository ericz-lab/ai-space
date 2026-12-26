/**
 * The `builtins` flow (`--drive=builtins`, dev/screenshots.ts), run in English and in Chinese: every built-in from every
 * way in lands on its one place inside the shell: its tile among All, the search box, a link in a page (`/?page=…`),
 * `aispace://`, `--open`, and a link in an app's frame. None makes a window, a tab or a page of its own. Then what is
 * left beside the shell: a tab opened from it, and an app whose page shows nothing.
 */
import { BrowserWindow } from "electron";
import type { PanelPage } from "../../shared/open.ts";
import type { Space } from "../spaces.ts";
import { cdpClick, cdpKey, contentsCount, type DriveDeps, type Found, shellOf, sleep } from "./helpers.ts";

/** Each built-in's place (src/web/shell/route.ts), and what only its page has. */
const PLACES: Partial<Record<PanelPage, { hash: RegExp; shows: string; foot?: true }>> = {
  store: { hash: /^\/tool\/store$/, shows: ".sh-tool.store" },
  orders: { hash: /^\/tool\/orders$/, shows: ".sh-tool.orders" },
  terminal: { hash: /^\/tool\/terminal$/, shows: ".sh-tool.terminal .term" },
  shortcuts: { hash: /^\/tool\/shortcuts$/, shows: ".sh-tool.shortcuts" },
  inbox: { hash: /^\/inbox$/, shows: ".sh-tool.inbox", foot: true },
  settings: { hash: /^\/settings(\/|$)/, shows: ".setnav [data-section]", foot: true },
};

export async function driveBuiltins(d: DriveDeps, sp: Space): Promise<Found> {
  const { hub, views, onLink, openKey, openUrl, runCommand } = d;
  const { page, js, hash, until, app, ownTab, clickIn, link } = shellOf(d, sp);
  const out: string[] = [];
  let ok = true;
  const check = (what: string, fine: boolean, detail = "") => {
    ok &&= fine;
    out.push(`${what} ${fine ? "ok" : `FAILED ${detail}`}`);
  };
  if (!(await until(async () => (await js("!!document.querySelector('.sh-sheet')")) === true, 10_000))) return { ok: false, detail: "the shell did not show" };
  await sleep(1500);
  const windows = () => BrowserWindow.getAllWindows().length;
  const shown = (sel: string) => js(`[...document.querySelectorAll(${JSON.stringify(sel)})].some((e) => e.getClientRects().length && document.body.innerText.trim().length > 20)`);
  const had = { contents: contentsCount(), windows: windows() };
  /** One way in, from another place of the shell. */
  const lands = async (how: string, b: PanelPage, act: () => unknown) => {
    const place = PLACES[b]!;
    const did = await act();
    const there = await until(() => hub.get().route === "/" && place.hash.test(hash()), 4000);
    const drawn = there && (await until(async () => (await shown(place.shows)) === true, 4000));
    const made = { contents: contentsCount() - had.contents, windows: windows() - had.windows, tabs: hub.get().tabs.length };
    check(`${b}: ${how}`, did !== false && there && drawn && !made.contents && !made.windows && !made.tabs, `did ${String(did)}, at ${hub.get().route} ${hash()}, page ${drawn}, made ${JSON.stringify(made)}`);
  };
  const away = async () => {
    runCommand("home");
    await until(() => hash() === "/all");
    await sleep(150);
  };
  // The view of the client's own settings is made once, the first time Settings shows.
  runCommand("space-settings");
  await sleep(1500);
  await away();
  had.contents = contentsCount();
  for (const b of Object.keys(PLACES) as PanelPage[]) {
    const { foot } = PLACES[b]!;
    const tile = foot ? `.sh-foot-item[href="#/${b}"]` : `.sh-tile-main[href="#/tool/${b}"]`;
    await away();
    await lands(foot ? "the rail's foot" : "its tile", b, async () => {
      await js(`document.querySelector(${JSON.stringify(tile)})?.scrollIntoView({ block: "center" }), 0`);
      return cdpClick(page()!, tile);
    });
    await away();
    // By its id, which it is known by in every language.
    await lands("the search box", b, async () => {
      runCommand("search");
      if (!(await until(async () => (await js("!!document.querySelector('.sh-search input')")) === true))) return false;
      const wc = page()!;
      wc.debugger.attach("1.3");
      await wc.debugger.sendCommand("Input.insertText", { text: b });
      await sleep(300);
      await cdpKey(wc, "Enter", "Enter", 13);
      wc.debugger.detach();
      return true;
    });
    await away();
    await lands("a link in the page", b, () => link(`/?page=${b}`));
    await away();
    await lands("aispace://", b, () => onLink(`aispace://open?app=builtin:${b}`));
    await away();
    await lands("--open", b, () => openKey(`builtin:${b}`));
    await away();
    await lands("a notification's address", b, () => openUrl(new URL(`/?page=${b}`, sp.conn.url).href));
  }
  // An app's link into the Space: the place in the shell, not the panel in a tab or a window.
  const notes = await app("notes");
  await notes?.executeJavaScript(`document.body.insertAdjacentHTML("afterbegin", '<a id="drive-settings" href="/?page=settings" target="_blank">Settings</a>')`);
  had.contents = contentsCount();
  await lands("a link in an app", "settings", () => notes !== null && clickIn(notes, "#drive-settings"));
  // A link to an app in a tab of its own, from a page of the shell: that tab.
  await away();
  await link("/apps/notes/");
  check("a link to an app in a new tab", await until(() => hub.get().route.startsWith("/app/") && hub.get().tabs.length === 1 && windows() === had.windows), `${hub.get().route}, tabs ${hub.get().tabs.length}`);
  for (const x of views.list(sp.conn.id)) views.close(sp.conn.id, x.id);
  d.go("/");
  // An app whose page shows nothing: its tab shows the card with Reload, not a bare ground.
  await ownTab("blank", "body");
  check("a tab with an empty page says so", await until(() => views.list(sp.conn.id).find((x) => x.id === "app:blank")?.problem === "empty", 12_000), JSON.stringify(views.list(sp.conn.id).map((x) => [x.id, x.problem])));
  return { ok, detail: out.join("; ") };
}
