import { expect, test } from "bun:test";
import { FakeDeskHost } from "./fake_host.ts";
import { FAKE_GREETING, FAKE_MODEL, FakeModel, tone } from "./fake_model.ts";
import { createLivedesk } from "./index.ts";
import { LiveSession } from "./session.ts";
import { buildTools } from "./tools/index.ts";
import type { ServerMessage } from "./types.ts";

// The dry run (docs/livedesk.md#trying-it-without-a-model): the scripted model and the recording desk
// through the real session core and the real tools.

const until = async (ok: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await Bun.sleep(10);
  if (!ok()) throw new Error("timed out");
};

test("a whole dry run in the default background mode: caption, speech, a note, pointer moves to one app only, a snapshot, an echo, the end", async () => {
  const host = new FakeDeskHost();
  const messages: ServerMessage[] = [];
  let audio = 0;
  const logs: string[] = [];
  const session = new LiveSession({
    id: "ld-dry",
    socket: {
      send: (m) => {
        if (typeof m === "string") messages.push(JSON.parse(m) as ServerMessage);
        else audio += m.byteLength;
      },
      close: () => {},
    },
    model: FAKE_MODEL,
    adapter: new FakeModel({ stepMs: 0, log: (l) => logs.push(l) }),
    openHost: async () => host,
    // The defaults, as SPACE_LIVEDESK_FAKE=1 builds them: the background (docs/livedesk.md#two-pointers).
    tools: buildTools({ viewOnly: false, denyApps: [] }).voice,
    config: { idleMs: 0, maxMs: 60_000, viewOnly: false },
  });
  const of = <T extends ServerMessage["type"]>(t: T) => messages.filter((m): m is Extract<ServerMessage, { type: T }> => m.type === t);
  session.handleText(JSON.stringify({ type: "start" }));
  await until(() => logs.some((l) => l.includes("computer answered")) && logs.some((l) => l.includes("ui_snapshot answered")));

  expect(of("ready")[0]).toMatchObject({ model: FAKE_MODEL, input: true, ax: true });
  expect(of("caption").filter((c) => c.final).map((c) => c.text)).toEqual([FAKE_GREETING]);
  expect(audio).toBe(tone().reduce((n, p) => n + p.byteLength, 0));
  expect(of("note")[0]).toMatchObject({ text: expect.stringContaining("Dry run"), x: 0.5, y: 0.12 });
  // Every input the desk got is a pointer move with no button, sent to the app in front by pid (the
  // background): nothing clicks, nothing is typed, the real pointer would not move.
  expect(host.inputs.length).toBeGreaterThan(0);
  expect(host.inputs.every((i) => i.type === "pointer" && i.buttons === 0 && i.target?.pid === 100)).toBe(true);
  expect(logs.find((l) => l.includes("computer answered"))).toContain('"mode":"background"');
  expect(session.trace.events.find((e) => e.ev === "tool.end" && e.name === "computer")).toMatchObject({ mode: "background", targets: [{ pid: 100, app: "Notes" }] });
  expect(of("action").every((a) => a.kind === "pointer")).toBe(true);
  expect(host.log.some((r) => r.kind === "snapshot")).toBe(true);

  session.handleText(JSON.stringify({ type: "text", text: "hello there" }));
  await until(() => of("caption").some((c) => c.text === "You said: hello there"));
  session.handleText(JSON.stringify({ type: "stop" }));
  expect(of("closed")).toHaveLength(1);
  expect(host.closed).toBe(true);
}, 15_000);

test("SPACE_LIVEDESK_FAKE: on by itself, the fake model, nothing missing", async () => {
  const { service } = createLivedesk({
    env: { SPACE_LIVEDESK_FAKE: "1" },
    dataDir: "/nonexistent",
    gateway: undefined,
    model: { run: async () => ({}) as never, overBudget: () => false, recordRefused: () => ({}) as never, recordExternal: () => ({}) as never } as never,
    delegateModel: () => "",
    localViewer: () => true,
    log: () => {},
  });
  expect(await service.status()).toMatchObject({ ok: true, on: true, model: FAKE_MODEL, missing: [] });
});
