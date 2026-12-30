/**
 * The `leave` flow (`--drive=leave`, dev/screenshots.ts): pages with unsaved changes (a `beforeunload`
 * that objects) in a tab, in a window a tab opened and inside the shell, left in every way the person
 * has. A hidden run has no dialog: `leaveAsked` keeps what each would have named and answers it.
 */
import type { WebContents, WebFrameMain } from "electron";
import { SHELL_TAB } from "../../shared/shell-page.ts";
import { leaveAsked } from "../leave-dialog.ts";
import type { Space } from "../spaces.ts";
import { cdpClick, type DriveDeps, type Found, shellOf, sleep, within } from "./helpers.ts";

/** Makes a page object from now on, and marks its document: a page left and loaded again has no mark. */
const UNSAVED = `window.__draft = "kept"; window.addEventListener("beforeunload", (e) => e.preventDefault()); true`;

export async function driveLeave(d: DriveDeps, sp: Space): Promise<Found> {
  const { views, hub, ctx } = d;
  const { until, app, ownTab, clickIn, page } = shellOf(d, sp);
  const conn = sp.conn.id;
  const bar = d.win()!.webContents;
  const out: string[] = [];
  let ok = true;
  const check = (what: string, fine: boolean, detail: string) => {
    ok &&= fine;
    out.push(`${what} ${fine ? "ok" : "FAILED"} (${detail})`);
  };
  /** Does it with that answer waiting, and says what was asked. */
  const asking = async (leave: boolean, act: () => unknown, done: () => boolean | Promise<boolean> = () => false, ms = 1200) => {
    leaveAsked.asked = [];
    leaveAsked.leave = leave;
    await act();
    await until(done, ms);
    return leaveAsked.asked.map((names) => names.join("+")).join("|") || "nothing";
  };
  const kept = async (w: WebContents | WebFrameMain) => (await within(w.executeJavaScript("window.__draft"), 1500)) === "kept";
  const tabs = () => hub.get().tabs.map((t) => t.id).join(",");
  const cross = () => cdpClick(bar, ".dk-tab-close");
  const unsaved = async (w: WebContents) => {
    await w.executeJavaScript(UNSAVED);
    await cdpClick(w, "h1");
  };

  const wc = await ownTab("slides", "#present");
  if (!wc) return { ok: false, detail: "no tab" };
  // Objects, but nobody has touched it: closed as a browser closes it.
  await wc.executeJavaScript(UNSAVED);
  let asked = await asking(false, () => d.runCommand("reload"), async () => !(await kept(wc)));
  check("a page nobody touched", asked === "nothing" && !(await kept(wc)), `asked ${asked}`);

  await until(() => !wc.isLoading());
  await unsaved(wc);
  asked = await asking(false, cross);
  check("the tab's ✕, Stay", asked === "Slides" && tabs() === "app:slides" && (await kept(wc)), `asked ${asked}, tabs ${tabs()}`);
  asked = await asking(false, () => d.runCommand("reload"));
  const loading = hub.get().tabs[0]?.loading;
  check("Reload, Stay", asked === "Slides" && (await kept(wc)) && !loading, `asked ${asked}, loading ${loading}`);
  await wc.executeJavaScript(`document.body.insertAdjacentHTML("beforeend", "<p><a id='away' href='audience'>Away</a></p>"); true`);
  asked = await asking(false, () => cdpClick(wc, "#away"));
  check("a link, Stay", asked === "Slides" && (await kept(wc)), `asked ${asked}, at ${wc.getURL()}`);
  asked = await asking(true, () => cdpClick(wc, "#away"), () => wc.getURL().endsWith("/audience") && !wc.isLoading());
  check("a link, Leave", asked === "Slides" && wc.getURL().endsWith("/audience"), `asked ${asked}, at ${wc.getURL()}`);
  await wc.executeJavaScript("history.back()");
  await until(() => !wc.getURL().endsWith("/audience") && !wc.isLoading());
  await unsaved(wc);
  asked = await asking(true, () => d.runCommand("reload"), async () => !(await kept(wc)));
  check("Reload, Leave", asked === "Slides" && !(await kept(wc)), `asked ${asked}`);

  // ---- a window the tab opened
  await until(() => !wc.isLoading());
  const open = async () => {
    await cdpClick(wc, "#present");
    await until(() => views.popupsOf(conn, "app:slides").length === 1 && !views.popupsOf(conn, "app:slides")[0]!.webContents.isLoading());
    const w = views.popupsOf(conn, "app:slides")[0]!;
    await unsaved(w.webContents);
    return w;
  };
  let pop = await open();
  asked = await asking(false, () => pop.close());
  check("a window, Stay", asked === "Slides · presenter" && !pop.isDestroyed() && (await kept(pop.webContents)), `asked ${asked}`);
  asked = await asking(true, () => pop.close(), () => pop.isDestroyed());
  check("a window, Leave", asked === "Slides · presenter" && pop.isDestroyed(), `asked ${asked}`);
  pop = await open();
  asked = await asking(true, () => pop.webContents.executeJavaScript("setTimeout(() => window.close(), 0); true"), () => pop.isDestroyed());
  check("a window that closes itself", asked === "Slides · presenter" && pop.isDestroyed(), `asked ${asked}`);
  pop = await open();
  asked = await asking(false, cross);
  check("the ✕ of a tab whose window objects", asked === "Slides · presenter" && !pop.isDestroyed() && tabs() === "app:slides", `asked ${asked}, tabs ${tabs()}`);

  // ---- a quit, with a tab, its window and an app inside the shell that object
  await unsaved(wc);
  const notes = await app("notes", "h1");
  if (!notes) return { ok: false, detail: `${out.join("; ")}; no notes` };
  await notes.executeJavaScript(UNSAVED);
  await clickIn(notes, "h1");
  asked = await asking(false, () => d.runCommand("quit"));
  const three = leaveAsked.asked[0]?.length === 3 && leaveAsked.asked.length === 1;
  check("quit, Stay", three && !pop.isDestroyed() && tabs() === "app:slides" && (await kept(wc)) && (await kept(notes)), `asked ${asked}, tabs ${tabs()}`);
  let ready = 0;
  asked = await asking(true, () => Promise.all([1, 2].map(() => ctx.quit(() => (ready++, false)))));
  check("quit twice, Leave", leaveAsked.asked.length === 1 && ready === 2, `asked ${leaveAsked.asked.length} time(s), went on ${ready}`);
  asked = await asking(false, () => views.command(conn, SHELL_TAB, "reload"));
  check("Reload of the shell with an app that objects", leaveAsked.asked.length === 1 && (await kept(notes)), `asked ${asked}`);

  // ---- a page that hangs, the client's own closing, and a page with nothing to lose
  d.go("/app/app%3Aslides");
  await sleep(300);
  asked = await asking(true, cross, () => tabs() === "");
  check("the ✕, Leave", leaveAsked.asked.length === 1 && tabs() === "" && pop.isDestroyed(), `asked ${asked}, tabs ${tabs() || "none"}, at ${hub.get().route}`);
  const hung = await ownTab("slides", "#present");
  if (!hung) return { ok: false, detail: `${out.join("; ")}; no second tab` };
  await unsaved(hung);
  void hung.executeJavaScript("for (;;);").catch(() => {});
  await sleep(200);
  let t0 = Date.now();
  asked = await asking(false, cross, () => tabs() === "", 4000);
  check("the ✕ of a page that hangs", asked === "nothing" && tabs() === "" && hung.isDestroyed(), `asked ${asked}, ${Date.now() - t0} ms`);
  const own = await ownTab("slides", "#present");
  if (!own) return { ok: false, detail: `${out.join("; ")}; no third tab` };
  await unsaved(own);
  asked = await asking(false, () => views.close(conn, "app:slides"), () => tabs() === "");
  check("closed by the client", asked === "nothing" && tabs() === "", `asked ${asked}`);
  d.go("/");
  const plain = await ownTab("slides", "#present");
  await cdpClick(plain!, "h1");
  t0 = Date.now();
  asked = await asking(false, cross, () => tabs() === "");
  check("a page with nothing to lose", asked === "nothing" && tabs() === "", `asked ${asked}, ${Date.now() - t0} ms`);
  check("the shell stands", page()?.isDestroyed() === false, hub.get().route);
  return { ok, detail: out.join("; ") };
}
