/**
 * The new shell as the panel (docs/electron-desktop.md#a-space-with-the-new-shell), driven against the fake Space:
 * `shell`, every way in and out of it; `shell-signin-*`, `shell-offline`, `shell-away` and
 * `shell-unreachable`, the states where the Space does not simply answer; `shell-mic` (with `--fake-media=denied`),
 * the way from a refused microphone to the system's page; `shell-<place>`, one place for its picture.
 */
import { Menu, type WebContents, webContents } from "electron";
import { CLIENT_SECTIONS } from "../../shared/client-settings.ts";
import { parseQuickChatSettings } from "../../shared/quick-chat.ts";
import { isShellPage, SHELL_TAB } from "../../shared/shell-page.ts";
import { micAsked } from "../microphone.ts";
import { SIGNIN_TAB } from "../views.ts";
import type { Space } from "../spaces.ts";
import { cdpClick, type DriveDeps, type Found, personClick, shellOf, sleep, within } from "./helpers.ts";

const password = `(() => { const i = document.querySelector('.auth-card input[type=password]'); if (!i) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'fake'); i.dispatchEvent(new Event('input', { bubbles: true })); setTimeout(() => document.querySelector('.auth-card button[type=submit]').click(), 100); return true; })()`;

export async function driveShell(d: DriveDeps, name: string, sp: Space): Promise<Found> {
  const { ctx, hub, views, go, openUrl, runCommand, onLink, openKey, sentToBrowser } = d;
  const conn = sp.conn.id;
  const { page, js, hash, until, at, link: open, ownTab, settingsView: view } = shellOf(d, sp);
  const inView = <T>(code: string) => within((view()?.executeJavaScript(code) ?? Promise.resolve(undefined)) as Promise<T>, 4000);
  const text = async () => String(await js("document.body.innerText"));
  const barTabs = async () => (await d.win()!.webContents.executeJavaScript("[...document.querySelectorAll('.dk-tabs .dk-tab')].map((e) => e.innerText.trim())")) as string[];
  const line = async () => String(await d.win()!.webContents.executeJavaScript("document.querySelector('.dk-signin-head, .dk-card')?.innerText ?? ''"));

  if (name === "shell-signin-builtin") {
    const card = await until(async () => (await js("!!document.querySelector('.auth-card input[type=password]')")) === true);
    await js(password);
    const inside = await until(async () => (await text()).includes("Tidy up last week"), 8000);
    const ready = await until(() => sp.monitor.status.kind === "ready");
    return { ok: card && inside && ready, detail: `the page's own card ${card}; then its conversations ${inside}; status ${sp.monitor.status.kind}` };
  }
  /** Never signed in, so which front end it has is not known yet: the client's card, then its view of the access layer. */
  const toAccess = async () => {
    runCommand("reload");
    await sleep(500);
    await d.win()!.webContents.executeJavaScript("document.querySelector('.dk-card .primary')?.click()");
    await until(() => hub.get().route === "/signin");
    await sleep(1500);
    return views.tab(conn, SIGNIN_TAB)?.view.webContents;
  };
  if (name === "shell-signin-both") {
    // The access layer, then the Space's own sign-in: the view ends after the first, and the shell's card asks for the password.
    await (await toAccess())?.executeJavaScript("document.getElementById('signin').click()");
    const card = await until(async () => (await js("!!document.querySelector('.auth-card input[type=password]')")) === true, 10_000);
    const ended = !views.tab(conn, SIGNIN_TAB) && hub.get().route === "/";
    await js(password);
    const inside = await until(async () => (await text()).includes("Tidy up last week"), 8000);
    const ready = await until(() => sp.monitor.status.kind === "ready");
    return { ok: ended && card && inside && ready, detail: `after the access layer its view ended ${ended}, the page's own card ${card}; then its conversations ${inside}; status ${sp.monitor.status.kind}` };
  }
  if (name === "shell-signin-late") {
    // Signed in with no page load of the view after it (it stays on the access layer's page): the client's own look ends the view.
    const there = !!(await toAccess());
    await sp.session.cookies.set({ url: sp.conn.url, name: "fake_access", value: "ok", path: "/" });
    await sp.monitor.fresh();
    const inside = await until(async () => (await text()).includes("Tidy up last week"), 10_000);
    const ended = !views.tab(conn, SIGNIN_TAB) && hub.get().route === "/";
    return { ok: there && ended && inside, detail: `the view was there ${there}, ended by itself ${ended}; status ${sp.monitor.status.kind}; its conversations ${inside}` };
  }
  if (name === "shell-signin-access") {
    await (await toAccess())?.executeJavaScript("document.getElementById('signin').click()");
    const inside = await until(async () => (await text()).includes("Tidy up last week"), 10_000);
    // Its cookie gone while the shell is open: the page stays, a line offers the sign-in, which happens in the same view.
    await sp.session.cookies.remove(sp.conn.url, "fake_access");
    await sp.monitor.fresh();
    await sleep(500);
    const said = await line();
    await d.win()!.webContents.executeJavaScript("document.querySelector('.dk-signin-head .btn2')?.click()");
    const login = await until(async () => (await text()).includes("Access layer"));
    const signing = await line();
    await js("document.getElementById('signin').click()");
    const back = await until(async () => (await text()).includes("Tidy up last week"), 10_000);
    const ready = await until(() => sp.monitor.status.kind === "ready");
    return { ok: inside && said.includes("Studio") && login && signing.includes("127.0.0.1") && back && ready && hub.get().route === "/", detail: `shell after the sign-in ${inside}; signed out: "${said.replace(/\s+/g, " ")}"; its page in the view ${login}, "${signing}"; back ${back}; status ${sp.monitor.status.kind}` };
  }
  const inside = await until(async () => (await js("!!document.querySelector('.sh-sheet')")) === true, 10_000);
  if (!inside) return { ok: false, detail: `the shell did not show: ${page()?.getURL()} ${(await text()).slice(0, 200)}` };
  if (["shell-offline", "shell-away", "shell-unreachable"].includes(name)) {
    // Everything of the Space's session goes to a port nothing listens on, its loopback Space included: no way to it.
    const cut = async (offline: boolean) => {
      await sp.session.setProxy(offline ? { proxyRules: "http://127.0.0.1:1", proxyBypassRules: "<-loopback>" } : { mode: "direct" });
      await sp.session.closeAllConnections();
    };
    openKey("app:notes");
    await until(() => hash() === "/app/notes");
    await cut(true);
    await sp.monitor.fresh();
    const away = (await until(async () => (await line()).includes("Studio"))) && (await text()).includes("Tidy up last week");
    const said = (await line()).replace(/\s+/g, " ");
    if (name === "shell-away") return { ok: away, detail: said };
    runCommand("reload");
    const card = await until(async () => (await d.win()!.webContents.executeJavaScript("!!document.querySelector('.dk-card')")) === true);
    await sleep(1200);
    if (name === "shell-unreachable") return { ok: card, detail: (await line()).replace(/\s+/g, " ") };
    await cut(false);
    await sp.monitor.fresh();
    const back = await until(async () => (await text()).includes("Tidy up last week"), 10_000);
    return { ok: away && card && back && hash() === "/app/notes", detail: `the page stays under "${said}" ${away}; a reload says why ${card}; back by itself ${back} at ${hash()}` };
  }
  if (name === "shell-mic") {
    const state = () => js("document.documentElement.getAttribute('data-client-mic')");
    const listen = () => js("navigator.mediaDevices.getUserMedia({ audio: true }).then(() => 'heard', (e) => e.name)");
    const follow = (link: string) => js(`void (location.href = ${JSON.stringify(link)})`);
    const out = [["before", await state(), "ok"], ["refused", await listen(), "NotAllowedError"]];
    await until(async () => (await state()) === "denied");
    out.push(["told", await state(), "denied"]);
    await follow("aispace://microphone");
    await until(() => micAsked.length === 1);
    await listen();
    await until(async () => (await state()) === "restart");
    out.push(["after the system's page", await state(), "restart"]);
    await follow("aispace://restart");
    await until(() => micAsked.length === 2);
    out.push(["asked", micAsked.join(", "), "the system's page, restart"], ["the page stays", String(isShellPage(page()?.getURL() ?? "", sp.conn.url)), "true"]);
    return { ok: out.every(([, is, want]) => is === want), detail: out.map(([what, is]) => `${what}: ${is}`).join("; ") };
  }
  if (name === "shell-elsewhere") {
    const out: string[] = [];
    let ok = true;
    const check = (what: string, yes: boolean, more = "") => {
      ok &&= yes;
      out.push(`${what} ${yes ? "ok" : `FAILED ${more}`}`);
    };
    const here = "/app/studio%2Fdesk", tab = "app:studio/desk";
    const app = () => page()?.mainFrame.frames.find((f) => /^https:\/\/desk\.apps\.test/.test(f.url));
    const said = async () => String(await within(app()?.executeJavaScript("document.getElementById('did')?.textContent ?? ''").catch(() => "") ?? Promise.resolve(""), 2000));
    const works = () => until(async () => (await said()) === "cookie kept: true, socket: true", 10_000);
    const card = () => until(async () => (await js("!!document.querySelector('.sh-own-tab') && !document.querySelector('.sh-app iframe')")) === true, 10_000);
    const reload = () => personClick(page(), "document.querySelector('.sh-head-actions button.icon-btn, .sh-head-actions button:not(.sh-talk)')");
    const sent = async (names: string[]) => {
      for (const c of await sp.session.cookies.get({})) if (names.includes(c.name)) await sp.session.cookies.remove(`https://${c.domain}/`, c.name);
    };
    openKey(tab);
    check("inside the shell", await at(here), hash());
    check("signed out: a card, no dead frame", await card(), await text());
    await personClick(page(), "document.querySelector('.sh-own-acts a')");
    const wc = () => views.tab(conn, tab)?.view.webContents;
    check("its tab has the sign-in", await until(() => /login\.access\.test/.test(wc()?.getURL() ?? ""), 10_000), wc()?.getURL());
    await wc()?.executeJavaScript("document.getElementById('signin').click()");
    check("signed in: back in the shell, the tab gone", (await at(here, 10_000)) && !views.tab(conn, tab), hub.get().route);
    check("the app works in its frame", await works(), await said());
    check("its header is the shell's bar", await until(async () => String(await js("document.querySelector('.sh-app .sh-bar-items')?.textContent + [...document.querySelectorAll('.sh-app .sh-bar-items button')].map((b) => b.getAttribute('aria-label')).join()")).includes("Refresh the digest")), String(await js("document.querySelector('.sh-app .sh-head')?.outerHTML")).slice(0, 600));
    await personClick(page(), "document.querySelector('.sh-app .sh-bar-items button')");
    check("a press there reaches it", await until(async () => (await app()?.executeJavaScript("document.querySelector('h1').textContent")) === "Refreshed"));
    // Another site's page, in a frame of its own beside the app, gets nothing of the app's.
    await js(`(() => { const f = document.createElement("iframe"); f.src = ${JSON.stringify(app()?.url.replace("desk.apps.test", "other.site.test") ?? "")}; document.body.append(f); })()`);
    await sleep(800);
    const seen = (await app()?.executeJavaScript("fetch('/seen').then((r) => r.json())")) as { leaked: string } | undefined;
    check("another site's page gets no cookie", seen?.leaked === "", JSON.stringify(seen));
    // The app's own sign-in over, the access layer's not: the frame comes back by itself.
    await sleep(5200);
    await sent(["desk"]);
    await reload();
    await sleep(300);
    check("signed in again unseen", (await works()) && !views.tab(conn, tab), await said());
    await sent(["desk", "team"]);
    await sleep(5200);
    await reload();
    check("signed out of both: the card again", await card(), await text());
    await personClick(page(), "document.querySelector('.sh-own-acts a')");
    await until(() => /login\.access\.test/.test(wc()?.getURL() ?? ""), 10_000);
    await wc()?.executeJavaScript("document.getElementById('signin').click()");
    check("and back", (await at(here, 10_000)) && (await works()), await said());
    return { ok, detail: out.join("; ") };
  }
  if (name !== "shell") {
    const place = name.slice("shell-".length);
    if (place === "settings") runCommand("space-settings");
    else if (place === "client-settings") runCommand("preferences");
    else if (place === "client-add" || place === "client-remove") {
      go("/settings/connections");
      await until(async () => (await inView("!!document.querySelector('[data-client-section=connections]')")) === true);
      await inView(place === "client-add" ? "document.querySelector('.setlink').click()" : "[...document.querySelectorAll('.dk-conn-actions .btn2')].at(-1).click()");
    } else if (place.startsWith("client-")) go(`/settings/${place.slice("client-".length)}`);
    else if (place === "inbox") runCommand("inbox");
    else if (place === "search") runCommand("search");
    else if (place === "all") runCommand("home");
    else if (place === "talk") openUrl(`${sp.conn.url}/#/talk/sess-plan`);
    else if (place === "drawer") await personClick(page(), "document.querySelector('.sh-bar button')");
    else if (place === "tabs") {
      openKey("app:notes");
      await sleep(800);
      await personClick(page(), "[...document.querySelectorAll('.sh-head-actions a[target=_blank]')].find((e) => e.getClientRects().length)");
      await sleep(800);
      go("/");
    } else if (place === "sheet" || place === "tab-sheet") {
      if (place === "tab-sheet") await ownTab("ledger").then(() => sleep(1500));
      hub.set({ sheet: true });
    } else if (place.startsWith("tab-")) {
      if (!(await ownTab(place.slice("tab-".length)))) return { ok: false, detail: "no tab" };
    } else if (place !== "home") openKey(`app:${place}`);
    await sleep(2500);
    return { ok: true, detail: `${place}: ${hash() || "home"}` };
  }

  const out: string[] = [];
  let ok = true;
  const check = (what: string, yes: boolean, more = "") => {
    ok &&= yes;
    out.push(`${what} ${yes ? "ok" : `FAILED ${more}`}`);
  };
  check("no bar tabs", (await barTabs()).length === 0, String(await barTabs()));
  check("no bridge", (await js("typeof window.space + typeof window.require + String(document.documentElement.dataset.panelHost)")) === "undefinedundefinedundefined");

  // An app from outside opens inside the shell, under the shell's one head.
  onLink("aispace://open?app=notes");
  check("app inside", (await at("/app/notes")) && (await until(async () => Number(await js("document.querySelectorAll('.sh-app iframe').length")) === 1)), hash());
  const framed = () => page()?.mainFrame.frames.map((f) => f.url) ?? [];
  check("its page in a frame", await until(() => framed().some((u) => u.includes("/apps/notes/"))), framed().join(" "));
  openKey("app:decks");
  check("package inside", (await at("/app/decks")) && (await until(() => framed().some((u) => /^http:\/\/decks-/.test(u)))), framed().join(" "));
  check("one head", Number(await js("[...document.querySelectorAll('.sh-head')].filter((e) => e.getClientRects().length).length")) === 1);
  check("no tab for them", hub.get().tabs.length === 0);
  if (process.platform === "darwin") {
    const own = () => js("(() => { const b = document.querySelector('.sh-space'); return b ? b.textContent.trim() : ''; })()");
    check("the page has the top", (await until(() => hub.get().shellHead)) && String(await own()).includes("Studio"), String(await own()));
  }

  // The menus, the notifications, the tray.
  for (const [command, where] of [["inbox", "/inbox"], ["terminal", "/tool/terminal"], ["space-settings", /^\/settings/], ["home", "/all"]] as const) {
    runCommand(command);
    check(command, await at(where), hash());
  }
  runCommand("previous-page");
  check("back", await at(/^\/settings/), hash());
  runCommand("next-page");
  check("forward", await at("/all"), hash());
  runCommand("chat");
  check("new conversation", await at(/^(?:\/(?:\?.*)?)?$/), hash());
  onLink("aispace://inbox");
  check("aispace://inbox", await at("/inbox"), hash());
  onLink("aispace://talk?id=sess-plan");
  check("aispace://talk", await at("/talk/sess-plan"), hash());
  onLink("aispace://open?place=%2F%23%2Fwork");
  check("aispace://open?place", await at("/work"), hash());
  openUrl(`${sp.conn.url}/#order=7`);
  check("an order", await at("/tool/orders/7"), hash());
  openUrl(`${sp.conn.url}/apps/ledger/`);
  check("a notification of an app", await at("/app/ledger"), hash());
  runCommand("search");
  check("search", await until(async () => (await js("!!document.querySelector('[role=dialog] input, .sh-search input')")) === true));
  await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");

  // Beside it: an app and a page of the shell in tabs of their own, another site in the browser.
  openKey("app:notes");
  await at("/app/notes");
  await sleep(600);
  await personClick(page(), "[...document.querySelectorAll('.sh-head-actions a[target=_blank]')].find((e) => e.getClientRects().length)");
  check("an app's own tab", await until(() => hub.get().route === "/app/app%3Anotes"), hub.get().route);
  check("with no bridge", (await within(views.tab(conn, "app:notes")!.view.webContents.executeJavaScript("typeof window.space"), 3000)) === "undefined");
  go("/");
  await sleep(500);
  await open("/#/talk/sess-plan");
  check("a conversation's own tab", await until(() => hub.get().route.startsWith("/app/page%3A")), hub.get().route);
  await until(async () => (await barTabs()).some((x) => x.includes("Plan the week")), 4000);
  check("the bar is back", !hub.get().shellHead);
  check("the bar", (await barTabs()).length === 3 && (await barTabs())[0]!.startsWith("Space"), (await barTabs()).join(" | "));
  go("/");
  await sleep(400);
  await open("https://example.com/away");
  check("another site", await until(() => sentToBrowser.some((u) => u.includes("example.com/away"))));
  await open("/?page=inbox");
  check("an old link", await at("/inbox"), hash());

  // The client's own settings: sections of the shell's Settings, drawn by the client's view over it.
  const bounds = () => {
    const children = d.win()!.contentView.children;
    const top = children.at(-1) as { webContents?: WebContents } | undefined;
    const at = children.at(-1)?.getBounds();
    return at && at.x >= 0 && top?.webContents === view() ? at : null;
  };
  // Drawn, not only asked for: the page is told so.
  const shows = (id: string) => until(async () => hash() === `/settings/client%3A${id}` && !!bounds() && (await inView(`!!document.querySelector('[data-client-section="${id}"]')`)) === true && (await js("JSON.parse(document.documentElement.getAttribute('data-client-settings') || '{}').shown")) === id);
  const gone = () => until(() => !bounds(), 3000);
  const pick = (key: string) => personClick(page(), `document.querySelector('.setnav [data-section="${key}"]')`);
  const items = (m: Menu): Electron.MenuItem[] => m.items.flatMap((i) => [i, ...(i.submenu ? items(i.submenu) : [])]);
  const settingsItem = items(Menu.getApplicationMenu() ?? new Menu()).find((i) => /^[^+]+\+(,|Comma)$/i.test(String(i.accelerator ?? "")));
  settingsItem?.click();
  check(`${settingsItem?.label ?? "Settings"} ${String(settingsItem?.accelerator ?? "")} in the menu: client settings in the shell`, (await shows("general")) && (await barTabs()).length === 3, `${hash()} ${JSON.stringify(bounds())}`);
  const listed = (await js("[...document.querySelectorAll('.setnav [data-section^=\"client:\"]')].map((e) => e.dataset.section.slice(7))")) as string[];
  check("all its sections in the menu", listed.join() === CLIENT_SECTIONS.join(), listed.join());
  check("no other row to them", (await js("!!document.querySelector('.setnav [data-section=desktop-client]')")) === false);
  const area = (await js("document.querySelector('.set-client').getBoundingClientRect().toJSON()")) as { x: number; y: number; width: number; height: number };
  const b = bounds();
  // The page's own view begins under the bar, while tabs beside the shell keep one.
  area.y += views.tab(conn, SHELL_TAB)!.view.getBounds().y;
  check("over the content area", !!b && Math.abs(b.x - area.x) <= 1 && Math.abs(b.y - area.y) <= 1 && Math.abs(b.width - area.width) <= 1 && Math.abs(b.height - area.height) <= 1, `${JSON.stringify(b)} ${JSON.stringify(area)}`);
  const drew: string[] = [];
  const wide: string[] = [];
  for (const id of CLIENT_SECTIONS) {
    await pick(`client:${id}`);
    if ((await shows(id)) && String(await inView("document.querySelector('.setbody').innerText")).length > 20) drew.push(id);
    if ((await inView("document.documentElement.scrollWidth > innerWidth")) !== false) wide.push(id);
  }
  check("no row wider than the page", !wide.length, wide.join());
  check("each opens", drew.length === CLIENT_SECTIONS.length, drew.join());
  // Picking in the menu is one place, as for the Space's sections: Back leaves the settings.
  runCommand("previous-page");
  check("back out of them", (await at("/inbox")) && (await gone()), hash());
  runCommand("next-page");
  check("and forward", await shows(CLIENT_SECTIONS.at(-1)!), hash());
  await pick("general");
  check("a Space's section takes its place", (await gone()) && (await until(async () => (await js("!!document.querySelector('.setbody .setcard')")) === true)), hash());
  onLink("aispace://settings");
  check("aispace://settings", await shows(CLIENT_SECTIONS.at(-1)!), hash());
  runCommand("previous-page");
  check("back to the Space's section", (await at("/settings/general")) && (await gone()), hash());
  // Every place that names a section: the menus of the Space, the tray, the ball, and the routes of older versions.
  const named: [string, () => void, (typeof CLIENT_SECTIONS)[number]][] = [
    ["Edit Connections", () => runCommand("edit-connections"), "connections"],
    ["the floating ball's menu", () => ctx.nav.settings("floating-ball"), "floating-ball"],
    ["the tray's line of this computer's Space", () => ctx.nav.settings("local-space"), "local-space"],
    ["the desk pet's menu", () => ctx.nav.settings("desk-pet"), "desk-pet"],
    ["the older /preferences route", () => go("/preferences/downloads"), "downloads"],
    ["a section by its name", () => go("/settings/voice"), "voice"],
  ];
  for (const [how, act, id] of named) {
    act();
    check(how, await shows(id), hash());
  }
  runCommand("search");
  check("nothing under a dialog", await gone());
  await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  check("there again after it", await shows("voice"));
  await personClick(page(), "document.querySelector('.sh-space')");
  await sleep(700);
  check("the client's own menu is not its to see", !!bounds());
  d.win()!.webContents.focus();

  // What the page says is not more than where and which.
  const say = (v: string) => js(`document.documentElement.setAttribute('data-client-settings-place', ${JSON.stringify(v)})`);
  const at0 = { section: "voice", left: 512, top: 44, right: 0, bottom: 0, focus: 0, end: false };
  for (const [what, bad] of [["a sliver", { ...at0, left: 1270 }], ["outside", { ...at0, left: -400 }], ["no such section", { ...at0, section: "passwords" }]] as const) {
    await say(JSON.stringify(bad));
    check(`a page that says ${what}`, await gone());
    await say(JSON.stringify(at0));
    await shows("voice");
  }
  const refused = async (call: string) => String(await inView(`window.space.invoke(${call}).then((r) => r?.error === 'not allowed' ? 'refused' : 'allowed')`));
  const calls = [await refused("'nav.go', '/'"), await refused("'direct.confirm', []"), await refused("'state.get'")].join();
  check("the view calls for settings only", calls === "refused,refused,allowed", calls);
  check("the page still has no bridge", (await js("typeof window.space")) === "undefined");

  // A press right after it moved is dropped; a moment later it counts.
  const tray = () => d.settings().menuBar;
  await pick("client:general");
  await shows("general");
  const had0 = tray();
  const press = () => inView("(() => { const r = document.querySelector('[role=switch]').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()").then((at) => cdpClick(view()!, at as [number, number]));
  await sleep(600);
  await press();
  check("a switch in it", await until(() => tray() !== had0));
  await press();
  await until(() => tray() === had0);

  // A choice end to end, as the keyboard makes it: Quick Chat's shortcut off is a shortcut given back to the system.
  const shortcut = () => parseQuickChatSettings(d.settings().features["quick-chat"]).shortcut;
  await pick("client:quick-chat");
  await shows("quick-chat");
  const was = shortcut();
  await inView("(() => { const s = document.querySelector('[data-client-section=\"quick-chat\"] select.setselect'); s.focus(); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'off'); s.dispatchEvent(new Event('change', { bubbles: true })); })()");
  check("a choice in it", was !== "off" && (await until(() => shortcut() === "off" && !(hub.get().features["quick-chat"] as { accelerator?: string | null } | undefined)?.accelerator)), `${was} → ${shortcut()}`);
  await pick("client:general");
  await shows("general");

  // The page's text size (interface.css) and zoom are the view's too, and it still stands exactly over the area.
  const fits = async () => {
    const r = (await js("document.querySelector('.set-client').getBoundingClientRect().toJSON()")) as { x: number; width: number };
    const z = page()!.getZoomFactor();
    const v = bounds();
    return !!v && Math.abs(v.x - r.x * z) <= 2 && Math.abs(v.width - r.width * z) <= 2;
  };
  const textAt = (size: string) => js(`document.documentElement.style.${size ? `setProperty('--sh-text', '${size}')` : "removeProperty('--sh-text')"}`);
  const scale = () => inView("getComputedStyle(document.documentElement).zoom");
  await textAt("1.25");
  check("the page's text size", (await until(async () => String(await scale()) === "1.25")) && (await until(fits, 2000)), `${await scale()} ${JSON.stringify(bounds())}`);
  await textAt("");
  await until(async () => String(await scale()) === "1");
  page()!.setZoomFactor(1.2);
  page()!.emit("zoom-changed", {}, "in");
  check("and its zoom", (await until(() => Math.abs(view()!.getZoomFactor() - 1.2) < 0.01)) && (await until(fits, 2000)), `${view()!.getZoomFactor()} ${JSON.stringify(bounds())}`);
  page()!.setZoomFactor(1);
  page()!.emit("zoom-changed", {}, "out");
  await until(() => Math.abs(view()!.getZoomFactor() - 1) < 0.01);
  const zoomed = async (id: string, factor: number) => {
    d.runCommand(id);
    return (await until(() => Math.abs(page()!.getZoomFactor() - factor) < 0.01 && Math.abs(view()!.getZoomFactor() - factor) < 0.01)) && (await until(fits, 2000));
  };
  check("the View menu's zoom, the page and the view over it", (await zoomed("zoom-in", 1.2 ** 0.5)) && (await zoomed("zoom-in", 1.2)) && (await zoomed("zoom-out", 1.2 ** 0.5)) && (await zoomed("actual-size", 1)), `${page()!.getZoomFactor()} ${view()!.getZoomFactor()} ${JSON.stringify(bounds())}`);

  // The keyboard goes in at one end of the view and out at the other.
  const tab = async (wc: WebContents, back = false) => {
    for (const type of ["keyDown", "keyUp"] as const) wc.sendInputEvent({ type, keyCode: "Tab", modifiers: back ? ["shift"] : [] });
    await sleep(250);
  };
  const focused = () => js("document.activeElement?.dataset.section ?? document.activeElement?.dataset.clientSettingsEdge ?? document.activeElement?.className");
  page()!.focus();
  await js("document.querySelector('.setnav [data-section=\"client:desk-pet\"]').focus()");
  await tab(page()!);
  check("Tab goes into it", (await until(async () => (await inView("document.activeElement?.getAttribute('role')")) === "switch", 2000)), `${await focused()} / ${await inView("document.activeElement?.tagName")}`);
  await tab(view()!, true);
  check("and Shift+Tab out of it", await until(async () => (await focused()) === "client:desk-pet", 2000), String(await focused()));

  // A reload draws the page anew: the view goes with the old one and comes with the new.
  let went = false;
  page()!.once("did-navigate", () => (went = !bounds()));
  runCommand("reload");
  check("it goes with the page", await until(() => went));
  check("and comes with it", await shows("general"), hash());
  onLink("aispace://inbox");
  check("and leaves with it", (await at("/inbox")) && (await gone()));

  // The mode and the language both ways, and the pet.
  await ctx.settings.set({ language: "zh" });
  check("language to the page", await until(async () => (await js("document.documentElement.lang")) === "zh-CN"));
  await js("(() => { localStorage.setItem('panel-lang', 'en'); dispatchEvent(new StorageEvent('storage', { key: 'panel-lang' })); })()");
  check("language from the page", d.flags.lang !== undefined || (await until(() => d.settings().language !== "zh")), d.settings().language);
  // The client answers a change with its mode and language together; nobody picks the next within that moment.
  await sleep(500);
  await js("(() => { localStorage.setItem('panel-appearance', JSON.stringify({ version: 1, presetId: 'aurora', mode: 'dark', overrides: { light: {}, dark: {} }, widgetStyle: 'color' })); dispatchEvent(new StorageEvent('storage', { key: 'panel-appearance' })); })()");
  check("mode from the page", await until(() => d.settings().appearance === "dark"), d.settings().appearance);
  check("the window wears it", await until(async () => (await d.win()!.webContents.executeJavaScript("document.documentElement.dataset.theme")) === "dark"));
  runCommand("quickChat.open");
  const quick = () => webContents.getAllWebContents().find((w) => w.getURL().includes("quick-chat"));
  check("Quick Chat wears its theme", await until(async () => (await within(quick()?.executeJavaScript("JSON.parse(localStorage.getItem('panel-appearance') || '{}').presetId") ?? Promise.resolve(), 1000)) === "aurora"));
  await ctx.settings.set({ appearance: "light" });
  check("mode to the page", await until(async () => (await js("document.documentElement.dataset.theme")) === "light"));
  const pet = async () => (await js("(() => { const p = document.querySelector('.pet'); return p ? getComputedStyle(p).display : 'none'; })()")) !== "none";
  const had = await until(pet, 3000);
  ctx.state.feature("deskPet", { ...(hub.get().features.deskPet as object), panelPetHidden: true });
  const hidden = await until(async () => !(await pet()));
  ctx.state.feature("deskPet", { ...(hub.get().features.deskPet as object), panelPetHidden: false });
  check("one pet", hidden && (!had || (await until(pet))), `had ${had}, hidden ${hidden}`);

  // What is read in the page leaves the client's counts at once.
  const unread = sp.monitor.live.unread;
  await js("fetch('/api/inbox/read-all', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status)");
  check("counts after a write", unread > 0 && (await until(() => sp.monitor.live.unread === 0, 3000)), `${unread} → ${sp.monitor.live.unread}`);

  runCommand("reload");
  await sleep(1500);
  check("reload keeps the place", await at("/inbox"), hash());

  // The old panel, one step away at its own address, in the same view.
  await js("void (location.href = '/classic')");
  check("the classic panel at /classic", await until(async () => new URL(page()?.getURL() ?? "about:blank").pathname === "/classic" && Number(await js("document.querySelectorAll('.tile').length")) > 3, 8000), page()?.getURL());
  check("in no tab of its own", hub.get().route === "/" && !hub.get().tabs.some((x) => x.url.includes("/classic")), hub.get().route);
  await js("void (location.href = '/')");
  check("and the shell again", await until(async () => (await js("!!document.querySelector('.sh-sheet')")) === true, 8000), page()?.getURL());
  return { ok, detail: out.join("; ") };
}
