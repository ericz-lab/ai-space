/**
 * Opening the apps of this computer (docs/electron-desktop.md#apps-of-this-computer): a client on
 * the Space's own machine is a viewer here to the Space (loopback, no forwarding header, no bearer:
 * `localViewer` in src/space/hosts.ts), so the Space answers it an app's loopback address, and the
 * client opens that in the app's tab; anything else gets the public address. The run in the window
 * is the driven flow `--drive=direct-local` (dev/screenshots.ts).
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import { openEntry, openLink } from "../shared/open.ts";
import { SpaceMonitor } from "./monitor.ts";
import { proxy } from "./proxy.ts";
import { SpaceClient } from "./space-client.ts";

let fake: FakeSpace;
beforeAll(() => {
  fake = startFakeSpace({ local: true });
});
afterAll(() => fake.stop());

const plain = async (url: string, init: RequestInit) => fetch(url, { ...init, redirect: "manual" });

test("on the Space's machine: the loopback address, for the panel and the client alike, opened as the app's tab", async () => {
  const local = fake.localApp!;
  // The panel's request through the proxy carries no forwarding header and no bearer.
  const r = await proxy(new Request("http://space-x/api/apps"), { space: fake.url, fetch: plain, files: async () => undefined });
  const apps = ((await r.json()) as { apps: { id: string; url: string; direct?: { url: string } }[] }).apps;
  expect(apps.find((a) => a.id === "clock")?.url).toBe(local.url);
  // The client's own catalogue (what links are matched against) has the same address.
  const m = new SpaceMonitor(new SpaceClient(fake.url, plain));
  await m.look();
  const entry = m.apps.find((a) => a.ref === "clock")!;
  expect(entry.link).toBe(local.url);
  const ctx = { space: fake.url, lang: "en", apps: m.apps };
  expect(openEntry(entry, ctx)).toMatchObject({ kind: "tab", id: "app:clock", url: local.url });
  // The panel's tile, clicked: a link to the loopback address is the app's tab, not the browser.
  expect(openLink(`${local.url}?x=1`, ctx)).toMatchObject({ kind: "tab", id: "app:clock" });
  // Another port on loopback is not that app.
  expect(openLink("http://127.0.0.1:1/", ctx).kind).toBe("external");
});

test("elsewhere (through a tunnel or a proxy): the public address", async () => {
  const r = await fetch(`${fake.url}/api/apps`, { headers: { "x-forwarded-for": "203.0.113.9" } });
  const apps = ((await r.json()) as { apps: { id: string; url: string }[] }).apps;
  expect(apps.find((a) => a.id === "clock")?.url).toBe(fake.localApp!.publicUrl);
});
