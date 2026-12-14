import { BrowserWindow } from "electron";
import { type Key as PageKey, translate as pageWords } from "../../../../../src/web/messages.ts";
import { type BuiltinPage, builtinPage, openEntry, type PanelPage } from "../../shared/open.ts";
import type { Space } from "../spaces.ts";
import { cdpKey, contentsCount, type DriveDeps, type Found, pages, sleep, within } from "./helpers.ts";

/**
 * The `builtins` flow: every built-in opened from every way a person opens one (src/main/drive/flows.ts).
 */
export async function driveBuiltins(d: DriveDeps, sp: Space): Promise<Found> {
  const { hub, views, sockets, go, perform, openUrl, runPanel, runCommand, lang, panelFrame, openKey, onLink, pageTitle } = d;
  const { pageEval, personClick, pageClick } = pages(d);
  const win = d.win();
  // Every built-in from every way a person opens one, against the shapes of the real Space (home
  // with its built-in tiles, Orders on screen 2, a package app on the Space's own origin, a widget
  // whose rows link to `/?page=…`, an Orders thread whose link is `/#order=7`): each time that
  // built-in's tab in the bar, with its name and icon, and its page shown by the panel's own
  // document (no new page, no new process); opened again, the same tab in front; never a window,
  // never the Space's own panel in a tab. Clicks and keys are a person's (CDP input), not `.click()`.
  const js = (code: string) => within(Promise.resolve(panelFrame()?.executeJavaScript(code)), 4000);
  // A Space with its own sign-in (the owner's): signed in on the panel's card first.
  if ((await js(`!!document.querySelector('.auth-card input[type=password]')`)) === true) {
    await js(`(() => { const i = document.querySelector('.auth-card input[type=password]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'fake'); i.dispatchEvent(new Event('input', { bubbles: true })); setTimeout(() => document.querySelector('.auth-card button[type=submit]').click(), 100); })()`);
    await sleep(3000);
  }
  // Settings opens on the section shown last: Account, the section that once left it blank (src/web/Auth.tsx).
  perform({ kind: "page", page: "settings", search: "?page=settings&section=account" }, sp.conn.id);
  await sleep(800);
  views.close(sp.conn.id, "builtin:settings");
  go("/");
  await sleep(300);
  const clickIn = (wc: Electron.WebContents | undefined, find: string, frame: boolean) => personClick(wc, find, frame);
  const click = (find: string) => clickIn(win!.webContents, find, true);
  // A built-in's tile by what it is (its entry), never by its name: the flow runs in either language.
  const tile = (b: string) => `document.querySelector('.page:not([inert]) .tile[data-entry="builtin:${b}"]')`;
  const others = () => new Set(BrowserWindow.getAllWindows().filter((w) => w !== win && !w.isDestroyed()).map((w) => w.id));
  const before = others();
  const stray = () => [...others()].filter((id) => !before.has(id)).length;
  // Every built-in the panel has (`BUILTIN_PAGES`); Orders, on screen 2, last.
  const builtins = ["settings", "inbox", "shortcuts", "terminal", "store", "develop", "pages", "desktop", "orders"] as const satisfies readonly BuiltinPage[];
  // The panel's words in the language the flow runs in (src/web/messages.ts): every piece of one, around its {vars}, on the page.
  const says = (key: PageKey) =>
    `[${pageWords(lang(), key)
      .split(/\{[a-z]+\}/)
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => JSON.stringify(x))
      .join(",")}].every((x) => document.body.innerText.includes(x))`;
  // What each page shows when it is really there (its own content, never a bare ground); the fake Space's own data is in English always.
  const shows: Record<string, string> = {
    settings: `document.querySelectorAll('.setnav button').length >= 9 && ${says("auth.changePassword")} && ${says("auth.sessions")}`,
    inbox: `document.body.innerText.includes('Waiting for you: Tidy the build') && ${says("inbox.readAll")}`,
    shortcuts: says("sc.blurb"),
    terminal: says("term.idleAfter"),
    store: says("catalog.none"),
    orders: says("orders.empty"),
    // The fake Space has no projects, pages or machines: their window shown is the page.
    develop: `[...document.querySelectorAll('.develop')].some((e) => e.offsetParent !== null)`,
    pages: `[...document.querySelectorAll('.pages-win')].some((e) => e.offsetParent !== null)`,
    desktop: `[...document.querySelectorAll('.desk')].some((e) => e.offsetParent !== null)`,
    chat: `document.body.innerText.includes('Tidy up last week')`,
  };
  const out: string[] = [];
  let ok = true;
  const seen = new Map<string, number>();
  const tabRoute = (id: string) => `/app/${encodeURIComponent(id)}`;
  /** One open: that built-in's tab in front, with its page, name and icon; the same tab when opened before; no window, no new page. */
  const check = async (how: string, b: string, act: () => Promise<string | void>) => {
    const id = b === "chat" ? "chat:notes/writer" : `builtin:${b}`;
    const contents = contentsCount();
    const did = (await act()) ?? "done";
    await sleep(1800);
    const tab = views.list(d.selected()).find((x) => x.id === id);
    const shown = await pageEval(id, shows[b]!);
    const said = shown === true ? "" : ` "${String(await pageEval(id, "document.body.innerText.replace(/\\s+/g, ' ').slice(0, 160)"))}"`;
    const again = seen.has(id);
    // The page's mount stays while its tab does: a mark left in it is still there when it is opened again.
    const mark = String(await pageEval(id, `document.querySelector('.overlay:not(.off)')?.dataset.driveSeen ?? ''`));
    if (!again) {
      seen.set(id, contents);
      await pageEval(id, `(() => { const o = document.querySelector('.overlay:not(.off)'); if (o) o.dataset.driveSeen = '1'; })()`);
    }
    const reused = !again || mark === "1";
    const made = contentsCount() - contents;
    const ones = views.list(d.selected()).filter((x) => x.id === id).length;
    const icon = String(await win!.webContents.executeJavaScript(`(() => { const i = document.querySelector('.dk-tab.on img'); return i ? (i.complete && i.naturalWidth > 0 ? 'drawn ' : 'not drawn ') + i.getAttribute('src').replace(/^.*\\//, '') : (document.querySelector('.dk-tab.on .dk-tab-glyph')?.textContent ?? 'none'); })()`));
    const leaked = views.list(d.selected()).filter((x) => x.id.startsWith("page:") && /\/(\?|#|$)/.test(new URL(x.url).pathname + new URL(x.url).search)).length;
    const iconOk = b === "chat" ? icon === "💬" : icon === `drawn ${b}.svg`;
    const titleOk = b === "chat" ? tab?.title === "Writer" : tab?.title === pageTitle(b as PanelPage);
    const fine = did !== "not found" && hub.get().route === tabRoute(id) && !!tab && !!tab.page && titleOk && iconOk && shown === true && reused && made === 0 && ones === 1 && stray() === 0 && leaked === 0 && !!tab.url && !tab.url.startsWith("aispace-ui:");
    ok &&= fine;
    out.push(`${how} ${b}: ${did === "clicked" || did === "done" ? "" : `${did}, `}tab "${tab?.title ?? "none"}" ${icon}, page ${shown === true ? "shown" : `${String(shown)}${said}`}, ${again ? (reused ? "same tab" : "another tab ✗") : "new tab"}${made ? `, ${made} new pages ✗` : ""}${fine ? "" : ` ✗ (route ${hub.get().route}, windows ${stray()}, tabs ${views.list(d.selected()).map((x) => x.id).join(",")})`}`);
    go("/");
    await sleep(300);
  };
  const layout = JSON.parse(String(await js(`fetch('/api/panel/layout').then((r) => r.text())`))) as { layout: { screens: { items: string[] }[] } };
  const screenOf = (b: string) => layout.layout.screens.findIndex((x) => x.items.includes(`builtin:${b}`)) + 1;
  for (const b of builtins) {
    // A tile of the screen it is pinned to (Orders is on screen 2, as on the real Space).
    await check(`screen ${screenOf(b)} tile`, b, async () => {
      runPanel({ screen: screenOf(b) });
      await sleep(900);
      return click(tile(b));
    });
    await check("library tile", b, async () => {
      runPanel({ page: "library" });
      await sleep(900);
      return click(tile(b));
    });
    // The command box on home: the built-in's name (its id, which it knows in every language), then Enter.
    await check("command box", b, async () => {
      runPanel({ screen: 1 });
      await sleep(900);
      if ((await click(`document.querySelector('.omni-field')`)) !== "clicked") return "not found";
      const wc = win!.webContents;
      if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
      await wc.debugger.sendCommand("Input.insertText", { text: b });
      await sleep(500);
      await cdpKey(wc, "Enter", "Enter", 13);
    });
    // A widget's row that links to the built-in's page (`/?page=…`).
    await check("widget link", b, async () => {
      runPanel({ screen: 1 });
      await sleep(900);
      return click(`[...document.querySelectorAll('.page:not([inert]) .widget-list a')].find((a) => a.innerText.includes(${JSON.stringify(`Go to ${b}`)}))`);
    });
    // aispace://open?app=<name> (or builtin:<name>) and --open=builtin:<name>, with the Library in front.
    await check("aispace://", b, async () => {
      runPanel({ page: "library" });
      await sleep(900);
      onLink(`aispace://open?app=${b === "orders" ? "builtin:orders" : b}`);
    });
    await check("--open", b, async () => openKey(`builtin:${b}`));
  }
  // The app menu's Settings, Inbox and Terminal, with an app's tab in front.
  const notes = sp.monitor.apps.find((a) => a.ref === "notes");
  for (const [cmd, b] of [["space-settings", "settings"], ["inbox", "inbox"], ["terminal", "terminal"]] as const) {
    if (notes) perform(openEntry(notes, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
    await sleep(1200);
    await check("app menu over a tab", b, async () => runCommand(cmd));
  }
  // The Terminal's tab connects over the socket shim: ＋ makes a session, its socket opens; the
  // session and its screen stay while another page is in front and the tab comes back; ✕ ends them.
  {
    perform(builtinPage("terminal"), sp.conn.id);
    await sleep(800);
    const did = await pageClick(`document.querySelector('.overlay:not(.off) .term .term-new')`);
    await sleep(2500);
    const open = await pageEval("builtin:terminal", `!!document.querySelector('.term-tab.open') && !!document.querySelector('.xterm')`);
    const fine = did === "clicked" && open === true && sockets.count >= 1;
    ok &&= fine;
    out.push(`terminal tab: ＋ ${did}, session ${open}, sockets ${sockets.count}${fine ? "" : " ✗"}`);
    const live = sockets.count;
    await pageEval("builtin:terminal", `document.querySelector('.term-tab.open')?.setAttribute('data-drive-kept', '1')`);
    go("/");
    await sleep(600);
    perform(builtinPage("settings"), sp.conn.id);
    await sleep(600);
    const hidden = String(await panelFrame()?.executeJavaScript(`(() => { const t = document.querySelector('.term'); return t ? (t.closest('.overlay').classList.contains('off') ? 'hidden' : 'shown') : 'gone'; })()`));
    await personClick(win!.webContents, `[...document.querySelectorAll('.dk-tab-main')].find((b) => b.innerText.trim() === ${JSON.stringify(pageTitle("terminal"))})`);
    await sleep(800);
    const kept = await pageEval("builtin:terminal", `!!document.querySelector('.term-tab.open[data-drive-kept="1"]') && !!document.querySelector('.overlay:not(.off) .xterm')`);
    const survived = hub.get().route === tabRoute("builtin:terminal") && hidden === "hidden" && kept === true && sockets.count === live;
    ok &&= survived;
    out.push(`terminal away and back: ${hidden} under Settings, session kept ${kept}, sockets ${live} → ${sockets.count}${survived ? "" : ` ✗ (route ${hub.get().route})`}`);
    // ✕ in the bar: the page leaves the panel's document, and its session's socket with it.
    await personClick(win!.webContents, `document.querySelector('.dk-tab.on .dk-tab-close')`);
    seen.delete("builtin:terminal");
    await sleep(1000);
    const gone = String(await panelFrame()?.executeJavaScript(`document.querySelectorAll('.term-tab.open').length`));
    const closed = gone === "0" && sockets.count === 0 && !views.list(d.selected()).some((x) => x.id === "builtin:terminal");
    ok &&= closed;
    out.push(`terminal tab ✕: sessions left ${gone}, sockets ${sockets.count}${closed ? "" : " ✗"}`);
    views.close(sp.conn.id, "builtin:settings");
    seen.delete("builtin:settings");
    go("/");
  }
  /** An open that stays in the panel (as a browser shows the launcher with that window over it): the panel's window, no new tab. */
  const inPanel = async (how: string, heading: string, act: () => Promise<string | void>) => {
    const tabs = views.list(d.selected()).length;
    const did = (await act()) ?? "done";
    await sleep(1500);
    const text = String((await js(`[...document.querySelectorAll('.overlay:not(.off)')].map((e) => e.innerText).join(' ').replace(/\\s+/g, ' ').trim()`)) ?? "");
    const fine = did !== "not found" && hub.get().route === "/" && views.list(d.selected()).length === tabs && stray() === 0 && text.startsWith(heading);
    ok &&= fine;
    out.push(`${how}: ${did === "clicked" || did === "done" ? "" : `${did}, `}route ${hub.get().route}, +tabs ${views.list(d.selected()).length - tabs}, panel shows "${text.slice(0, 24)}"${fine ? "" : " ✗"}`);
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(300);
    await js(`document.querySelectorAll('.overlay:not(.off)').forEach((o) => o.dispatchEvent(new MouseEvent('click', { bubbles: true })))`);
    await sleep(300);
  };
  // The real Space's Orders thread (`/#order=7`): its link in the Inbox's tab, and as a notification's.
  await inPanel("the Inbox tab's Orders thread link", pageWords(lang(), "orders.title"), async () => {
    perform(builtinPage("inbox"), sp.conn.id);
    await sleep(1200);
    await pageClick(`[...document.querySelectorAll('.overlay:not(.off) :is(.inbox-row, li, button)')].find((e) => (e.innerText || '').includes('Waiting for you'))`);
    await sleep(800);
    return pageClick(`[...document.querySelectorAll('.overlay:not(.off) a.inbox-pill')].find((a) => a.getAttribute('href') === '/#order=7')`);
  });
  ok &&= views.list(d.selected()).some((x) => x.id === "builtin:inbox");
  await inPanel("notification link /#order=7", pageWords(lang(), "orders.title"), async () => openUrl(new URL("/#order=7", sp.conn.url).href));
  await inPanel("link /#inbox", pageWords(lang(), "inbox.title"), async () => openUrl(new URL("/#inbox", sp.conn.url).href));
  // A chat page (the tray's running turn, Quick Chat's link): its tab, resuming the conversation;
  // the fake's running turn of notes/writer is that session ("Tidy up last week's meeting notes").
  await check("chat page link", "chat", async () => openUrl(new URL("/?page=chat&agent=notes%2Fwriter&session=sess-r1", sp.conn.url).href));
  views.close(sp.conn.id, "chat:notes/writer");
  seen.delete("chat:notes/writer");
  // The floating chat (an agent's tile stays in the panel), then its "Open in a new tab" button.
  await check("floating chat's Open in a new tab", "chat", async () => {
    runPanel({ hash: "chat=notes%2Fwriter" });
    await sleep(1500);
    const floating = String(await js(`!!document.querySelector('.overlay:not(.off) .chat .icon-btn[aria-label=${JSON.stringify(pageWords(lang(), "chat.openTab"))}]')`));
    if (floating !== "true") return "no floating chat";
    await js(`(() => { const r = [...document.querySelectorAll('.chat-row, .chat-sessions button, button')].find((e) => (e.innerText || '').includes('Tidy up last week')); r && r.click(); })()`);
    await sleep(800);
    return click(`document.querySelector('.overlay:not(.off) .chat .icon-btn[aria-label=${JSON.stringify(pageWords(lang(), "chat.openTab"))}]')`);
  });
  // A package app's tab on the Space's own origin: its links to a built-in open that built-in's tab
  // (never the Space's panel in that tab or a window); its link to `/` shows the panel.
  const digest = sp.monitor.apps.find((a) => a.ref === "digest");
  if (digest) {
    const into = async (b: string, id: string) => {
      perform(openEntry(digest, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
      await sleep(1200);
      await check(`package app's ${id === "settings" ? "target=_blank" : "same-tab"} link`, b, async () => clickIn(views.tab(sp.conn.id, "app:digest")?.view.webContents, `document.getElementById(${JSON.stringify(id)})`, false));
    };
    await into("settings", "settings");
    await into("inbox", "inbox");
    perform(openEntry(digest, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
    await sleep(1000);
    const home = await clickIn(views.tab(sp.conn.id, "app:digest")?.view.webContents, `document.getElementById('home')`, false);
    await sleep(1500);
    const stays = views.tab(sp.conn.id, "app:digest")?.view.webContents.getURL() ?? "";
    const back = home === "clicked" && hub.get().route === "/" && stays.includes("/_space/apps/digest");
    ok &&= back;
    out.push(`package app's link to /: route ${hub.get().route}, its tab still on ${stays.replace(sp.conn.url.replace(/\/$/, ""), "")}${back ? "" : " ✗"}`);
    views.close(sp.conn.id, "app:digest");
  } else {
    ok = false;
    out.push("no package app ✗");
  }
  // A page tab's own link to an app: the app's tab.
  {
    perform(builtinPage("inbox"), sp.conn.id);
    await sleep(800);
    await pageEval("builtin:inbox", `void window.open('/apps/notes/', '_blank')`);
    await sleep(1500);
    const fine = hub.get().route === tabRoute("app:notes") && stray() === 0;
    ok &&= fine;
    out.push(`the Inbox tab's link to Notes: route ${hub.get().route}${fine ? "" : " ✗"}`);
    views.close(sp.conn.id, "app:notes");
  }
  // ✕ on a built-in's page (it goes to `/`, the launcher in a browser's tab): its tab closes, the panel shows.
  {
    perform(builtinPage("settings"), sp.conn.id);
    await sleep(1000);
    const did = await pageClick(`document.querySelector('.overlay:not(.off) .settings .win-close')`);
    await sleep(1200);
    const unmounted = String(await panelFrame()?.executeJavaScript(`document.querySelectorAll('.panel.settings').length`));
    const fine = did === "clicked" && hub.get().route === "/" && !views.list(d.selected()).some((x) => x.id === "builtin:settings") && unmounted === "0";
    ok &&= fine;
    out.push(`✕ on the Settings page: ${did}, route ${hub.get().route}, settings left mounted ${unmounted}, tabs ${views.list(d.selected()).map((x) => x.id).join(",")}${fine ? "" : " ✗"}`);
  }
  // A real app still opens as its tab.
  runPanel({ page: "library" });
  await sleep(900);
  await click(`document.querySelector('.page:not([inert]) .tile[data-entry="app:notes"]')`);
  await sleep(1500);
  const appTab = hub.get().route === tabRoute("app:notes");
  ok &&= appTab;
  out.push(`app tile: route ${hub.get().route}`);
  // Nothing opened a window, and no tab ever showed the Space's own panel page.
  const panelTabs = views.list(d.selected()).filter((x) => x.id.startsWith("page:")).map((x) => x.id);
  ok &&= stray() === 0 && panelTabs.length === 0;
  out.push(`windows ${stray()}, tabs of the Space's panel [${panelTabs.join(",")}], tabs [${views.list(d.selected()).map((x) => x.id).join(",")}]`);
  for (const x of views.list(d.selected())) views.close(d.selected()!, x.id);
  go("/");
  // An app whose page shows nothing: its tab shows the card with Reload, not a bare ground.
  const blank = sp.monitor.apps.find((a) => a.ref === "blank");
  if (blank) perform(openEntry(blank, { space: sp.conn.url, lang: lang(), apps: sp.monitor.apps }), sp.conn.id);
  await sleep(10_000);
  const problem = views.list(d.selected()).find((x) => x.id === "app:blank")?.problem ?? "none";
  ok &&= problem === "empty";
  out.push(`app with an empty page: ${problem}`);
  return { ok, detail: out.join("; ") };
}
