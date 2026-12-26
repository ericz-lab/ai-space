import { Menu } from "electron";
import { CLIENT_PAGE_KEY, CLIENT_SECTIONS, SETTINGS_TAB } from "../../shared/client-settings.ts";
import { openEntry } from "../../shared/open.ts";
import { parseQuickChatSettings } from "../../shared/quick-chat.ts";
import type { Space } from "../spaces.ts";
import { cdpKey, contentsCount, type DriveDeps, type Found, pages, sleep, within } from "./helpers.ts";

/**
 * The client's settings in the Settings tab (docs/electron-desktop.md#settings), as a person reaches
 * them: Settings… (the "preferences" command the menu and the tray run), ⌘, , the app menu's item and the Settings tile all end in the one tab of
 * the Space; each of the client's sections there shows its own content; a switch and a choice reach
 * the main process; every place that named a section lands on it; no other page has the bridge.
 */
export async function driveSettings(d: DriveDeps, sp: Space): Promise<Found> {
  const { ctx, hub, views, go, perform, runPanel, runCommand, lang, panelFrame } = d;
  const { pageEval, personClick, pageClick } = pages(d);
  const win = d.win();
  const out: string[] = [];
  let ok = true;
  const note = (what: string, fine: boolean, detail = "") => {
    ok &&= fine;
    out.push(`${what}${detail ? ` ${detail}` : ""}${fine ? "" : " ✗"}`);
  };
  const ID = SETTINGS_TAB;
  const route = `/app/${encodeURIComponent(ID)}`;
  const js = (code: string) => pageEval(ID, code);
  // The Settings tab is a page of the panel's own document: opening it makes no page of its own.
  const contents0 = contentsCount();
  const shownKey = async () => String(await js(`(() => { const b = document.querySelector('.setnav button.on, .setnav button[aria-current]'); const c = document.querySelector('.sethost [data-client-page]'); const k = b?.dataset.section ?? 'none'; return c ? '${CLIENT_PAGE_KEY}' : k.startsWith('client:') ? 'loading ' + k : k; })()`));
  /** The Desktop Client part at the top of the page's scroll (a deep link lands on its heading), or none. */
  const topPart = async () => String(await js(`(() => { const body = document.querySelector('.setbody'); const parts = [...document.querySelectorAll('.sethost [data-client-section]')]; if (!body || !parts.length) return 'none'; const top = body.getBoundingClientRect().top; const p = parts.find((e) => e.getBoundingClientRect().bottom > top + 40); return p ? p.dataset.clientSection : 'none'; })()`));
  const until = async (test: () => boolean | Promise<boolean>, ms = 4000) => {
    for (let t = 0; t < ms; t += 150) {
      if (await test()) return true;
      await sleep(150);
    }
    return !!(await test());
  };
  const ones = () => views.list(sp.conn.id).filter((x) => x.id === ID).length;
  /** The Settings tab in front at a client section (any, or `want`), shown by the panel's document, no page of its own made. */
  const inTab = async (how: string, want?: string) => {
    const there = await until(async () => hub.get().route === route && (await shownKey()) === (want ?? (await shownKey())) && (await shownKey()).startsWith(want ? "" : "client:"), 5000);
    const key = await shownKey();
    const same = contentsCount() === contents0;
    note(how, there && ones() === 1 && same, `→ route ${hub.get().route}, section ${key}, tabs ${ones()}${same ? "" : `, ${contentsCount() - contents0} new pages`}`);
  };

  // Settings… (the app menu's, the tray's): the tab at the Desktop Client page.
  runCommand("preferences");
  await inTab("Settings… (preferences)", CLIENT_PAGE_KEY);
  const nav = JSON.parse(String(await js(`JSON.stringify([...document.querySelectorAll('.setnav button[data-section]')].map((b) => b.dataset.section))`))) as string[];
  note("one Desktop Client item, last in the nav", nav.filter((k) => k.includes(":")).join() === CLIENT_PAGE_KEY && nav.at(-1) === CLIENT_PAGE_KEY && !(await js(`!!document.querySelector('.setnav h4')`)), nav.join(","));
  note("the Space's own sections above it", nav.length - 1 >= 5, String(nav.length - 1));
  go("/");
  await sleep(500);

  // ⌘, : the key, as a person presses it in the window (a hidden run has no key window, so the menu's accelerator may not see it).
  win!.webContents.focus();
  await cdpKey(win!.webContents, ",", "Comma", 188, process.platform === "darwin" ? 4 : 2);
  let byKey = await until(() => hub.get().route === route, 2500);
  let keyHow = "CDP keys";
  if (!byKey) {
    // Electron's own input events go through the window's key handling, the menu's key equivalents included.
    keyHow = "input events";
    const modifiers: ("meta" | "control")[] = [process.platform === "darwin" ? "meta" : "control"];
    win!.webContents.sendInputEvent({ type: "keyDown", keyCode: ",", modifiers });
    win!.webContents.sendInputEvent({ type: "keyUp", keyCode: ",", modifiers });
    byKey = await until(() => hub.get().route === route, 2500);
  }
  out.push(`${process.platform === "darwin" ? "⌘," : "Ctrl+,"} as ${keyHow} in the window: ${byKey ? "opened" : "not seen (a hidden run has no key window for the menu's accelerator; the item itself follows)"}`);
  if (byKey) await inTab("⌘,");
  go("/");
  await sleep(500);

  // The app menu's Settings… (what ⌘, runs): its item, by its shortcut.
  const items = (m: Electron.Menu): Electron.MenuItem[] => m.items.flatMap((i) => [i, ...(i.submenu ? items(i.submenu) : [])]);
  const menuItem = items(Menu.getApplicationMenu() ?? new Menu()).find((i) => /(^|\+)(,|Comma)$/i.test(String(i.accelerator ?? "")) && !/shift/i.test(String(i.accelerator)));
  menuItem?.click();
  await inTab(`app menu "${menuItem?.label ?? "none"}" ${String(menuItem?.accelerator ?? "")}`, CLIENT_PAGE_KEY);

  // The Desktop Client page: each part under its heading with its own content, a chip that jumps to it; what is merged into the Space's sections is not here.
  const parts = CLIENT_SECTIONS.filter((id) => id !== "desk-pet");
  const listed = String(await js(`[...document.querySelectorAll('.sethost [data-client-section]')].map((e) => e.dataset.clientSection).join(',')`));
  note("its parts, in order", listed === parts.join(","), listed);
  for (const id of parts) {
    const r = JSON.parse(String(await js(`JSON.stringify((() => { const c = document.querySelector('.sethost [data-client-section="${id}"]'); return { text: (c?.innerText ?? '').replace(/\\s+/g, ' ').trim(), cards: c ? c.querySelectorAll('.setcard, .setrow').length : 0, head: c?.querySelector('.dk-part-title')?.innerText ?? '', wide: document.documentElement.scrollWidth > document.documentElement.clientWidth }; })())`)) || "{}") as { text: string; cards: number; head: string; wide: boolean };
    const did = await pageClick(`document.querySelector('.dk-chip[data-jump="${id}"]')`);
    // A part near the end lands as far as the page scrolls.
    const end = async () => Boolean(await js(`(() => { const b = document.querySelector('.setbody'); return !!b && b.scrollTop + b.clientHeight >= b.scrollHeight - 2; })()`));
    const landed = await until(async () => (await topPart()) === id || (await end()), 2000);
    note(`part ${id}`, r.text.length > 40 && r.cards > 0 && !!r.head && !r.wide && did === "clicked" && landed, `"${r.head}": ${r.cards} rows, chip ${did}${landed ? "" : `, top ${await topPart()}`}${r.wide ? ", wider than the page" : ""}`);
  }
  const merged = JSON.parse(String(await js(`JSON.stringify({ lang: !!document.querySelector('.sethost [data-client-section="general"] select'), voiceLang: !!document.querySelector('.sethost [data-client-section="voice"] select option[value="same"]') })`))) as { lang: boolean; voiceLang: boolean };
  note("no language, appearance or voice language rows of its own", !merged.lang && !merged.voiceLang, JSON.stringify(merged));

  // A switch end to end: Downloads › "Open the list when a download starts", clicked; the main process has it.
  const openList = () => !!(d.settings().features.downloads as { openList?: boolean } | undefined)?.openList;
  const before = openList();
  const sw = await pageClick(`[...document.querySelectorAll('.sethost [data-client-section="downloads"] input[role=switch]')].pop()`);
  const flipped = await until(() => openList() !== before, 2500);
  const drawnNow = async () => String(await js(`[...document.querySelectorAll('.sethost [data-client-section="downloads"] input[role=switch]')].pop()?.checked`));
  await until(async () => (await drawnNow()) === String(!before), 2500);
  const drawn = await drawnNow();
  note("downloads open-list switch", sw === "clicked" && flipped && drawn === String(!before), `(${sw}) main process ${before} → ${openList()}, switch drawn ${drawn}`);

  // A choice end to end: Quick Chat's shortcut, to Off. The select is focused and changed as a keyboard does it
  // (a mouse would open the system's own menu, which a hidden run cannot close).
  const shortcut = () => parseQuickChatSettings(d.settings().features["quick-chat"]).shortcut;
  const was = shortcut();
  await js(`(() => { const s = document.querySelector('.sethost [data-client-section="quick-chat"] select.setselect'); s.focus(); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'off'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const changed = await until(() => shortcut() === "off", 2500);
  const qcState = () => hub.get().features["quick-chat"] as { accelerator?: string | null } | undefined;
  await until(() => !qcState()?.accelerator, 2500);
  const qc = qcState();
  note("quick chat shortcut", changed, `${was} → ${shortcut()}, registered ${qc?.accelerator ?? "none"}`);

  // A Space's own section in the tab, then the Settings tile: the same tab, still on that section (as the panel keeps it).
  await pageClick(`document.querySelector('.setnav button[data-section="appearance"]')`);
  await until(async () => (await shownKey()) === "appearance");
  go("/");
  await sleep(600);
  runPanel({ page: "library" });
  await sleep(1200);
  const tile = await personClick(win!.webContents, `document.querySelector('.page:not([inert]) .tile[data-entry="builtin:settings"]')`, true);
  await inTab(`Settings tile (${tile})`, "appearance");

  // The desk pet's rows under the pet row of the Space's General, one place for the pet.
  await pageClick(`document.querySelector('.setnav button[data-section="general"]')`);
  await until(async () => (await shownKey()) === "general");
  const petText = async () => String(await js(`(() => { const r = document.querySelector('.setcard .sethost-rows [data-client-rows="desk-pet"]'); return r ? r.innerText.trim() : 'none'; })()`));
  await until(async () => (await petText()) !== "none", 2500);
  const petRows = await petText();
  note("the desk pet's rows in General", petRows !== "none", petRows);

  // Every place that named a section lands on it, in the same tab, without loading it again.
  await js(`window.__kept = 1`);
  const deep: [string, () => void, string][] = [
    ["Edit Connections (Space menu)", () => runCommand("edit-connections"), "connections"],
    ["the old route /preferences/voice", () => go("/preferences/voice"), "voice"],
    ["the floating ball's menu", () => ctx.nav.settings("floating-ball"), "floating-ball"],
    ["the tray's This Computer's Space line", () => ctx.nav.settings("local-space"), "local-space"],
    ["the desk pet's menu", () => ctx.nav.settings("desk-pet"), "desk-pet"],
    ["a route /settings/downloads (--route, a second launch)", () => go("/settings/downloads"), "downloads"],
  ];
  for (const [how, act, id] of deep) {
    go("/");
    await sleep(300);
    act();
    if (id === "desk-pet") {
      await inTab(how, "general");
      continue;
    }
    await inTab(how, CLIENT_PAGE_KEY);
    const at = await until(async () => (await topPart()) === id, 1500);
    note(`  at its heading`, at, await topPart());
  }
  note("never loaded again", (await js(`window.__kept`)) === 1);

  // The bridge is the panel's frame's own (through the window's page), never an app's tab's; it answers only the client's settings channels.
  const notes = sp.monitor.apps.find((a) => a.ref === "notes");
  if (notes) perform(openEntry(notes, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
  await sleep(2500);
  const appWc = views.tab(sp.conn.id, "app:notes")?.view.webContents;
  const bridges = { app: String(appWc ? await within(appWc.executeJavaScript("typeof window.space"), 3000) : "no page"), panel: String(await within(Promise.resolve(panelFrame()?.executeJavaScript("typeof window.space")), 3000)) };
  note("the bridge in the panel's frame only", bridges.app === "undefined" && bridges.panel === "object", JSON.stringify(bridges));
  const ask = (channel: string, arg: string) => js(`window.space.invoke(${JSON.stringify(channel)}, ${JSON.stringify(arg)}).then((r) => 'answered ' + JSON.stringify(r).slice(0, 40), (e) => 'refused: ' + e.message)`);
  const refused = { nav: String(await ask("nav.go", "/")), tabs: String(await ask("tabs.select", "app:notes")), state: String(await ask("state.get", "")) };
  note("its other channels refused", refused.nav.startsWith("refused") && refused.tabs.startsWith("refused") && refused.state.startsWith("answered"), JSON.stringify(refused));
  views.close(sp.conn.id, "app:notes");
  // The picture: the tab at the client's Voice section.
  ctx.nav.settings("voice");
  await sleep(1500);
  return { ok, detail: out.join("; ") };
}

/**
 * The client's settings with no Space to show them (none saved, signed out, out of reach):
 * Settings… opens the window's own Settings page, Connections and This Computer's Space among it.
 */
export async function driveSettingsAlone(d: DriveDeps): Promise<Found> {
  const { hub, views, spaces, go, runCommand } = d;
  const win = d.win();
  const out: string[] = [];
  let ok = true;
  const note = (what: string, fine: boolean, detail = "") => {
    ok &&= fine;
    out.push(`${what}${detail ? ` ${detail}` : ""}${fine ? "" : " ✗"}`);
  };
  const shell = (code: string) => within(win!.webContents.executeJavaScript(code), 3000);
  const status = spaces.get(d.selected())?.monitor.status.kind ?? "no Space";
  await sleep(1500);
  const was = hub.get().route;
  runCommand("preferences");
  await sleep(1200);
  note(`(${status}, route was ${was}) Settings…`, hub.get().route === "/settings" && views.list(d.selected()).length === 0, `→ ${hub.get().route}`);
  for (const id of ["connections", "local-space", "general", "desk-pet"] as const) {
    go(`/settings/${id}`);
    await sleep(800);
    const r = JSON.parse(String(await shell(`JSON.stringify((() => { const c = document.querySelector('.sethost [data-client-section="${id}"]'); return { text: (c?.innerText ?? '').replace(/\\s+/g, ' ').trim(), rows: c ? c.querySelectorAll('.setrow, .setcard').length : 0 }; })())`)) || "{}") as { text: string; rows: number };
    note(`part ${id}`, hub.get().route === `/settings/${id}` && r.text.length > 20 && r.rows > 0, `${hub.get().route}: ${r.rows} rows, "${r.text.slice(0, 48)}…"`);
  }
  // Nothing merged into a Space's section is out of reach here: the language row is the client's own.
  go("/settings/general");
  await sleep(500);
  const langRow = Boolean(await shell(`!!document.querySelector('.sethost [data-client-section="general"] select option[value="system"]')`));
  note("language and appearance here", langRow);
  // The picture: Connections, where a Space is added or signed in again.
  go("/settings/connections");
  await sleep(800);
  return { ok, detail: out.join("; ") };
}
