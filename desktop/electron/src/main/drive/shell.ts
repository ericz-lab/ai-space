/**
 * The new shell as the panel (docs/electron-desktop.md#a-space-with-the-new-shell), driven against the fake Space with
 * `shell`: `shell`, every way in and out of it; `shell-signin-*`, `shell-offline`, `shell-away` and
 * `shell-unreachable`, the states where the Space does not simply answer; `shell-mic` (with `--fake-media=denied`), the
 * way from a refused microphone to the system's page; `shell-<place>`, one place for its picture.
 */
import { webContents } from "electron";
import { isShellPage, SHELL_TAB } from "../../shared/shell-page.ts";
import { micAsked } from "../microphone.ts";
import type { Space } from "../spaces.ts";
import { cdpClick, type DriveDeps, type Found, pages, sleep, within } from "./helpers.ts";

const password = `(() => { const i = document.querySelector('.auth-card input[type=password]'); if (!i) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'fake'); i.dispatchEvent(new Event('input', { bubbles: true })); setTimeout(() => document.querySelector('.auth-card button[type=submit]').click(), 100); return true; })()`;

export async function driveShell(d: DriveDeps, name: string, sp: Space): Promise<Found> {
  const { ctx, hub, views, go, openUrl, runCommand, onLink, openKey, sentToBrowser } = d;
  const { personClick } = pages(d);
  const conn = sp.conn.id;
  const page = () => views.tab(conn, SHELL_TAB)?.view.webContents;
  const js = <T>(code: string) => within((page()?.executeJavaScript(code) ?? Promise.resolve(undefined)) as Promise<T>, 4000);
  const text = async () => String(await js("document.body.innerText"));
  const url = () => page()?.getURL() ?? "";
  const hash = () => url().split("#")[1] ?? "";
  const barTabs = async () => (await d.win()!.webContents.executeJavaScript("[...document.querySelectorAll('.dk-tabs .dk-tab')].map((e) => e.innerText.trim())")) as string[];
  const until = async (ok: () => boolean | Promise<boolean>, ms = 6000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await ok()) return true;
    return false;
  };
  const line = async () => String(await d.win()!.webContents.executeJavaScript("document.querySelector('.dk-signin-head, .dk-card')?.innerText ?? ''"));

  if (name === "shell-signin-builtin") {
    const card = await until(async () => (await js("!!document.querySelector('.auth-card input[type=password]')")) === true);
    await js(password);
    const inside = await until(async () => (await text()).includes("Tidy up last week"), 8000);
    const ready = await until(() => sp.monitor.status.kind === "ready");
    return { ok: card && inside && ready, detail: `the page's own card ${card}; then its conversations ${inside}; status ${sp.monitor.status.kind}` };
  }
  if (name === "shell-signin-access") {
    // Never signed in: which front end it has is not known yet, so the client's card and its view first; then the shell.
    runCommand("reload");
    await sleep(500);
    await d.win()!.webContents.executeJavaScript("document.querySelector('.dk-card .primary')?.click()");
    await until(() => hub.get().route === "/signin");
    await sleep(1500);
    await views.tab(conn, "signin")?.view.webContents.executeJavaScript("document.getElementById('signin').click()");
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
  if (!inside) return { ok: false, detail: `the shell did not show: ${url()} ${(await text()).slice(0, 200)}` };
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
    out.push(["asked", micAsked.join(", "), "the system's page, restart"], ["the page stays", String(isShellPage(url(), sp.conn.url)), "true"]);
    return { ok: out.every(([, is, want]) => is === want), detail: out.map(([what, is]) => `${what}: ${is}`).join("; ") };
  }
  if (name !== "shell") {
    const place = name.slice("shell-".length);
    if (place === "settings") runCommand("space-settings");
    else if (place === "client-settings") runCommand("preferences");
    else if (place === "inbox") runCommand("inbox");
    else if (place === "search") runCommand("search");
    else if (place === "all") runCommand("home");
    else if (place === "tabs") {
      openKey("app:notes");
      await sleep(800);
      await personClick(page(), "[...document.querySelectorAll('.sh-head-actions a[target=_blank]')].find((e) => e.getClientRects().length)");
      await sleep(800);
      go("/");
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
  const at = (h: string | RegExp) => until(() => hub.get().route === "/" && (typeof h === "string" ? hash() === h : h.test(hash())));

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
  go("/");
  await sleep(500);
  const open = async (href: string) => {
    await js(`(() => { const a = document.createElement('a'); a.id = 'drive-open'; a.href = ${JSON.stringify(href)}; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = 'open'; a.style.cssText = 'position:fixed;left:40%;top:40%;z-index:99999;padding:20px;background:#fff'; document.body.append(a); })()`);
    const clicked = await cdpClick(page()!, "#drive-open");
    await js("document.getElementById('drive-open')?.remove()");
    return clicked;
  };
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

  // The client's settings, by the menu and by the shell's own link to them.
  runCommand("preferences");
  check("client settings", (await until(() => hub.get().route === "/settings")) && (await until(async () => (await d.win()!.webContents.executeJavaScript("!!document.querySelector('[data-client-page]')")) === true)));
  await d.win()!.webContents.executeJavaScript("document.querySelector('[data-tab=settings] .dk-tab-close').click()");
  check("and back", await until(() => hub.get().route === "/"));
  runCommand("space-settings");
  await until(async () => (await js("!!document.querySelector('.setnav [data-section=desktop-client]')")) === true);
  await personClick(page(), "document.querySelector('.setnav [data-section=desktop-client]')");
  check("and from the Space's", await until(() => hub.get().route === "/settings"));
  onLink("aispace://inbox");
  await at("/inbox");

  // The mode and the language both ways, and the pet.
  await ctx.settings.set({ language: "zh" });
  check("language to the page", await until(async () => (await js("document.documentElement.lang")) === "zh-CN"));
  await js("(() => { localStorage.setItem('panel-lang', 'en'); dispatchEvent(new StorageEvent('storage', { key: 'panel-lang' })); })()");
  check("language from the page", d.flags.lang !== undefined || (await until(() => d.settings().language !== "zh")), d.settings().language);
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
  return { ok, detail: out.join("; ") };
}
