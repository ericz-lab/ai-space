import type { LocalSpaceView } from "../../shared/local-space.ts";
import { type DriveDeps, type Found, sleep } from "./helpers.ts";

/**
 * The first launch and this computer's own Space, stopped (dev/screenshots.ts, against a stub payload,
 * a stub installed release and the fake Space; never this computer's own):
 *
 * - `first-launch-install`, `-failed`, `-remote`: Get Started until the installer runs, until it
 *   failed; the link's form.
 * - `first-launch-removed`: the Space here opened by itself, its connection removed, and for three
 *   seconds nothing brings it back; the button does; removed once more for the picture.
 * - `own-down-details`, `-starting`, `-failed`, `-start`: the card of the stopped Space, its Details,
 *   while Start works, after it failed, and until the page is there.
 * - `own-down-line`, `own-down-other`: the Space goes away with its page open; one the client does not manage.
 */
export async function driveFirstLaunch(d: DriveDeps, name: string): Promise<Found> {
  const { ctx, hub, views } = d;
  const page = <T>(code: string) => d.win()!.webContents.executeJavaScript(code) as Promise<T>;
  const click = (sel: string) => page<boolean>(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); b?.click(); return !!b; })()`);
  const text = (sel: string) => page<string>(`(document.querySelector(${JSON.stringify(sel)})?.innerText ?? "").replace(/\\s+/g, " ").trim()`);
  const until = async (fn: () => unknown, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return true;
    return false;
  };
  const fl = () => hub.get().firstLaunch;

  if (name === "first-launch-install") {
    await click(".dk-start");
    await sleep(2500);
    const s = fl();
    return { ok: s.phase === "installing" && s.stage === "placing", detail: s.phase === "installing" ? `installing ${s.stage} ${s.progress.toFixed(3)}` : `phase ${s.phase}` };
  }
  if (name === "first-launch-failed") {
    await click(".dk-start");
    const ok = await until(() => fl().phase === "failed");
    await sleep(300);
    await click(".dk-welcome-details summary");
    await sleep(300);
    return { ok, detail: await text(".dk-welcome-inner") };
  }
  if (name === "first-launch-remote") {
    const ok = await click(".dk-welcome-other");
    await sleep(400);
    return { ok: ok && (await page<boolean>("document.activeElement?.id === 'dk-url'")), detail: await text(".dk-form") };
  }
  if (name === "first-launch-removed") {
    const saved = () => ctx.connections.all().length;
    const opened = await until(() => saved() === 1 && hub.get().route === "/");
    const remove = async () => {
      await ctx.connections.remove(ctx.connections.all()[0]?.id ?? "");
      await sleep(3000);
      const s = fl();
      return saved() === 0 && hub.get().route === "/welcome" && s.phase === "choose" && s.found;
    };
    const stays = await remove();
    await click(".dk-start");
    const back = await until(() => saved() === 1 && hub.get().route === "/");
    const again = await remove();
    return { ok: opened && stays && back && again, detail: `opened by itself ${opened}; removed, it stays away ${stays}; a click opens it ${back}; and again ${again}` };
  }

  const card = () => text(".dk-card");
  if (name === "own-down-other") {
    const ok = await until(async () => (await card()).includes("space start"));
    return { ok, detail: await card() };
  }
  if (name === "own-down-line") {
    // The page is open; the fake Space stops by itself after a while (dev/screenshots.ts `stops`).
    const line = () => text(".dk-signin-head");
    await until(() => !!views.shellPage(d.selected() ?? ""));
    const ok = await until(async () => {
      await d.spaces.get(d.selected())?.monitor.look();
      return page<boolean>("!!document.querySelector('.dk-signin-head .btn2')");
    }, 15_000);
    await sleep(1000);
    return { ok, detail: await line() };
  }
  const managed = await until(async () => page<boolean>("document.querySelectorAll('.dk-card .btn2').length === 2"));
  const said = await card();
  if (name === "own-down-details") {
    await click(".dk-card .btn2");
    const shown = await until(() => page<boolean>("!!document.querySelector('.dk-card .dk-tail')"));
    // Still open a moment later, and drawn for the picture.
    await sleep(500);
    const end = await card();
    // The network's error is behind Details only.
    return { ok: managed && shown && !said.includes("ERR_") && end.includes("ERR_"), detail: end };
  }
  await click(".dk-card .btn2.primary");
  if (name === "own-down-starting") {
    const ok = await until(() => (hub.get().features["local-space"] as LocalSpaceView | undefined)?.action === "start" && page<boolean>("!!document.querySelector('.dk-card .dk-progress')"));
    await sleep(500);
    return { ok, detail: await card() };
  }
  if (name === "own-down-failed") {
    const ok = await until(() => page<boolean>("!!document.querySelector('.dk-card .form-err')"));
    await sleep(500);
    return { ok, detail: await card() };
  }
  // own-down-start: it comes up, and its page takes the card's place.
  const started = Date.now();
  const up = await until(async () => hub.get().status[d.selected() ?? ""]?.kind === "ready" && !(await page<boolean>("!!document.querySelector('.dk-card')")), 15_000);
  const ms = Date.now() - started;
  await sleep(1500);
  return { ok: managed && up, detail: `"${said}"; its page ${up} after ${ms} ms` };
}
