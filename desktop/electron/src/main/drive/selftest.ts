/**
 * `--selftest` (src/shared/flags.ts): a run of the client, its window beside the displays, checks what only a running app
 * shows, as far as a program can drive it, and prints one line per check (`[selftest] ok|fail <name>:
 * <what it found>`): the window shown, closing it hides it, the Dock (`activate`) and the tray's Open
 * bring it back, the tray's menu (each Space with its state, turns, unread threads and Inbox, then
 * Quick Chat, Open, Settings, Quit) and the application menu (their items, shortcuts and a click on
 * each kind), Quick Chat opened from the tray with the keyboard in its field, a link given at launch, links and pages handed over by a second launch, a link to the
 * running app (`open-url`), open at login, and Quit. dev/lifecycle.ts runs it against the fake Space
 * and makes the second launches; it reads `[selftest] second <n>` as its cue.
 *
 * What a program cannot do here, a person checks: a real click on the Dock icon and on the menu bar
 * icon, a shortcut typed on the keyboard (an application menu's key equivalents are handled by the
 * system's menu, which a synthetic key event does not reach), and a link opened from another app.
 */
import { app, BrowserWindow, Menu, type MenuItem, type WebContents } from "electron";
import type { LoginItem } from "../login.ts";
import { AppTray } from "../tray.ts";
import { cdpClick, OWN_TAB } from "./helpers.ts";
import type { Settings } from "../../shared/settings.ts";

export type SelftestHooks = {
  win: () => BrowserWindow | null;
  route: () => string;
  go: (route: string) => void;
  runCommand: (id: string) => void;
  loginItem: LoginItem;
  setLaunchAtLogin: (on: boolean) => Promise<unknown>;
  settings: () => Settings;
  /** Where the shell of the selected Space is (`/app/notes`), while it is in front; else "". */
  place: () => string;
  /** The shell's page. */
  shell: () => WebContents | undefined;
  onSecondInstance: (fn: (argv: string[]) => void) => void;
  quit: () => void;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 5000) => {
  for (let t = 0; t < ms && !ok(); t += 50) await sleep(50);
  return ok();
};
const say = (ok: boolean, name: string, detail: string) => console.log(`[selftest] ${ok ? "ok" : "fail"} ${name}: ${detail}`);

function items(menu: Menu): MenuItem[] {
  return menu.items.flatMap((i) => [i, ...(i.submenu ? items(i.submenu) : [])]);
}

export async function selftest(h: SelftestHooks): Promise<void> {
  const visible = () => !!h.win()?.isVisible();
  const second: string[][] = [];
  h.onSecondInstance((argv) => second.push(argv));

  // The window comes up, on the link given at launch (dev/lifecycle.ts passes aispace://open?app=notes).
  say(await until(visible, 10_000), "window shown", `visible ${visible()}, focused ${!!h.win()?.isFocused()}`);
  const launched = await until(() => h.place() === "/app/notes", 8000);
  say(launched, "link at launch", `at ${h.place()}`);

  // Closing hides it; the Dock brings it back (the `activate` a Dock click sends).
  h.win()?.close();
  await sleep(400);
  const hidden = !!h.win() && !h.win()!.isDestroyed() && !visible();
  say(hidden, "close hides", `window kept ${!!h.win() && !h.win()!.isDestroyed()}, visible ${visible()}`);
  app.emit("activate");
  say(await until(visible, 2000), "dock reopens", `visible ${visible()} after activate`);

  // The tray: its menu (the fake Space "Studio": one turn working, unread threads), Open after a
  // close, Settings, Quick Chat.
  await until(() => !!AppTray.current?.menu.items.some((i) => /Inbox \(\d+ unread\)/.test(i.label)), 5000);
  const tray = AppTray.current;
  const labels = tray ? tray.menu.items.map((i) => (i.type === "separator" ? "—" : i.label.trim())) : [];
  const has = (re: RegExp) => labels.some((l) => re.test(l));
  // The client's settings: sections of the shell's Settings page.
  const settingsShown = (id = "") => h.place().startsWith(`/settings/client%3A${id}`);
  const parts = { space: has(/^Studio$/), working: has(/^\d+ working$/), turn: has(/^↻ /), thread: has(/^● /), inbox: has(/^Inbox \(\d+ unread\)$/), quickChat: has(/^Quick Chat$/), open: has(/^Open /), settings: has(/^Settings/), quit: has(/^Quit /) };
  const absent = Object.entries(parts).filter(([, ok]) => !ok).map(([k]) => k);
  say(!!tray && h.settings().menuBar && tray.size.width > 0 && !absent.length, "tray shown", `menuBar ${h.settings().menuBar}; icon ${tray?.size.width}x${tray?.size.height}; menu: ${labels.join(" | ")}${absent.length ? `; missing ${absent.join(", ")}` : ""}`);
  const item = (re: RegExp) => tray?.menu.items.find((i) => re.test(i.label.trim()));
  if (tray) {
    h.win()?.close();
    await sleep(300);
    const open = item(/^Open /);
    open?.click();
    say(!!open && (await until(visible, 2000)), "tray open", `${open?.label ?? "no Open item"} → visible ${visible()}`);
    item(/^Settings/)?.click();
    const prefs = await until(settingsShown, 4000);
    say(prefs, "tray settings", `at ${h.place()}`);
  }

  // The application menu: every command with a shortcut, then a click on a few of them.
  const appMenu = Menu.getApplicationMenu();
  const all = appMenu ? items(appMenu) : [];
  const shortcuts = all.filter((i) => i.accelerator).map((i) => `${i.label} ${i.accelerator}`);
  const accs = all.filter((i) => i.accelerator).map((i) => String(i.accelerator));
  const unique = new Set(accs).size === accs.length;
  const want = ["Settings", "Inbox", "New Conversation", "All Apps", "Back", "Forward", "Terminal", "Reload", "Open in Browser", "Main Window"];
  const missing = want.filter((w) => !all.some((i) => i.label.startsWith(w) && i.accelerator));
  say(!!appMenu && unique && !missing.length, "app menu", `${appMenu?.items.map((m) => m.label).join(", ")}; ${accs.length} shortcuts, unique ${unique}${missing.length ? `; missing ${missing.join(", ")}` : ""}`);
  console.log(`[selftest] shortcuts: ${shortcuts.join("; ")}`);
  const click = (label: string) => all.find((i) => i.label.startsWith(label))?.click();
  click("Inbox");
  const there = await until(() => h.place() === "/inbox", 3000);
  await sleep(1000);
  const inbox = await h.shell()?.executeJavaScript("[...document.querySelectorAll('.sh-tool.inbox')].some((e) => e.getClientRects().length && e.innerText.length > 20)").catch(() => false);
  say(there && inbox === true, "menu inbox", `at ${h.place()}; the Inbox's page shown ${inbox}`);
  click("Settings");
  say(await until(settingsShown, 4000), "menu settings", `at ${h.place()}`);
  // From an app's own tab beside it.
  await h.shell()?.executeJavaScript("location.hash = '#/app/notes'");
  await sleep(1000);
  if (h.shell()) await cdpClick(h.shell()!, OWN_TAB);
  const beside = await until(() => h.route() === "/app/app%3Anotes", 3000);
  click("Back to Space");
  say(beside && (await until(() => h.route() === "/", 2000)), "menu back to space", `from the app's own tab ${beside}, route ${h.route()}`);
  click("Close");
  await sleep(400);
  const closed = !visible();
  click("Main Window");
  say(closed && (await until(visible, 2000)), "menu close and main window", `hidden after Close ${closed}, shown after Main Window ${visible()}`);

  // Open at login: the toggle reaches the login item (the dry one: nothing is registered with the system here).
  await h.setLaunchAtLogin(true);
  const on = await h.loginItem.get();
  await h.setLaunchAtLogin(false);
  const off = await h.loginItem.get();
  say(on && !off && !h.settings().launchAtLogin, "open at login", `dry ${h.loginItem.dry}; on ${on}, then off ${!off}`);

  // A link to the running app (macOS sends it as open-url).
  app.emit("open-url", { preventDefault() {} }, "aispace://open?app=photos");
  say(await until(() => h.place() === "/app/photos", 4000), "link to the running app", `at ${h.place()}`);

  // Second launches: dev/lifecycle.ts starts them on cue; this instance gets their arguments.
  h.go("/");
  h.win()?.hide();
  console.log("[selftest] second 1");
  const a = await until(() => second.length >= 1, 20_000);
  const linked = await until(() => h.place() === "/app/ledger" && visible(), 4000);
  say(a && linked, "second launch with a link", `argv had ${second[0]?.find((x) => x.startsWith("aispace:")) ?? "no link"}; at ${h.place()}; visible ${visible()}`);
  console.log("[selftest] second 2");
  const b = await until(() => second.length >= 2, 20_000);
  // The older Preferences route still leads to the client's settings, at Connections.
  const paged = await until(() => settingsShown("connections"), 4000);
  say(b && paged, "second launch with a page", `at ${h.place()}`);

  // Quick Chat from the tray: shown, the key window, the keyboard in its message field. Last, and brief: it is
  // the one check that takes the keyboard from whoever works on this computer (quitting gives it back).
  const quickChat = item(/^Quick Chat$/);
  quickChat?.click();
  const qc = () => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().includes("/_desktop/quick-chat.html"));
  const field = async () => String((await qc()?.webContents.executeJavaScript("document.hasFocus() + ' ' + (document.activeElement?.closest('.chat-input') ? 'field' : document.activeElement?.tagName ?? 'none')").catch(() => "")) ?? "");
  let where = "";
  const shown = await until(() => !!qc()?.isVisible(), 5000);
  for (let t = 0; t < 8000 && !/^true field$/.test(where); t += 100) {
    where = await field();
    await sleep(100);
  }
  const w = qc();
  say(!!quickChat && shown && !!w?.isFocused() && where === "true field", "quick chat from the tray", `visible ${!!w?.isVisible()}, focused ${!!w?.isFocused()}, on top ${!!w?.isAlwaysOnTop()}, page focus and active element: ${where || "none"}`);
  w?.hide();

  console.log("[selftest] quitting");
  h.quit();
}
