import { type DriveDeps, type Found, sleep, within } from "./helpers.ts";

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
