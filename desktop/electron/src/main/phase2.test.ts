/** Phase 2's main-process pieces, against the fake Space (dev/fake-space.ts) and injected seams. No Electron. */
import { afterEach, describe, expect, test } from "bun:test";
import { FAKE_HEARD, type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import { FRAME_BYTES } from "../shared/audio.ts";
import type { CapsuleView, TryView } from "../shared/capsule.ts";
import { CapsuleFlow, type FlowDeps, type SpeechLike } from "./capsule-flow.ts";
import { CatalogService } from "./catalog.ts";
import { fallbackDecision, initialLive, joinText, liveStep, liveText, type LiveState, startMessage } from "./live-protocol.ts";
import { autostartEntry, AutostartLoginItem, DryLoginItem, ElectronLoginItem, HIDDEN_FLAG } from "./login.ts";
import { sendOrder } from "./send.ts";
import { settingsSource } from "./session.ts";
import { applyPatch, checkRemoteUrl, DEFAULTS, isDeviceCredential, parseSettings, serializeSettings, SettingsStore, speechLanguageOf, uiLanguages } from "./settings.ts";
import { SpaceClient } from "./space-client.ts";
import { platformSocket, SpeechSession, voiceStatus } from "./speech.ts";

let fake: FakeSpace | null = null;
afterEach(() => {
  fake?.stop();
  fake = null;
});
const clientOf = (f: FakeSpace, bearer = "tok") => new SpaceClient({ baseUrl: f.url, bearer: async () => bearer, local: true });
const frame = (n = FRAME_BYTES) => new Uint8Array(n).fill(1);

describe("live protocol", () => {
  const feed = (s: LiveState, ...inputs: Parameters<typeof liveStep>[1][]) => {
    const sent: unknown[] = [];
    let close = false;
    for (const i of inputs) {
      const r = liveStep(s, i);
      s = r.state;
      sent.push(...r.send);
      close ||= !!r.close;
    }
    return { s, sent, close };
  };
  test("start, then frames held until ready go out first, in order", () => {
    const a = frame(10).fill(1);
    const b = frame(10).fill(2);
    const c = frame(10).fill(3);
    const { s, sent } = feed(initialLive("zh"), { kind: "frame", data: a }, { kind: "open" }, { kind: "frame", data: b }, { kind: "message", data: '{"type":"loading"}' }, { kind: "message", data: '{"type":"ready"}' }, { kind: "frame", data: c });
    expect(sent[0]).toBe(startMessage("zh"));
    expect(JSON.parse(sent[0] as string)).toEqual({ type: "start", format: "pcm_s16le", sample_rate: 16000, channels: 1, language: "zh" });
    expect(sent.slice(1)).toEqual([a, b, c]);
    expect(s).toMatchObject({ phase: "ready", loading: true, sentBytes: 30, pending: [] });
  });
  test("stop before ready: stop follows the held frames", () => {
    const { s, sent } = feed(initialLive("en"), { kind: "open" }, { kind: "frame", data: frame(8) }, { kind: "stop" }, { kind: "frame", data: frame(8) }, { kind: "message", data: '{"type":"ready"}' });
    expect(sent.slice(1).map((x) => (typeof x === "string" ? x : "audio"))).toEqual(["audio", '{"type":"stop"}']);
    expect(s.phase).toBe("stopping");
  });
  test("partials replace, finals commit; done ends it", () => {
    let { s } = feed(initialLive("zh"), { kind: "open" }, { kind: "message", data: '{"type":"ready"}' }, { kind: "message", data: '{"type":"partial","segment_id":0,"text":"查一下"}' });
    expect(liveText(s)).toEqual({ committed: "", tentative: "查一下" });
    ({ s } = feed(s, { kind: "message", data: '{"type":"final","segment_id":0,"text":"查一下下周五"}' }, { kind: "message", data: '{"type":"partial","segment_id":1,"text":"去杭州"}' }));
    expect(liveText(s)).toEqual({ committed: "查一下下周五", tentative: "去杭州" });
    const end = feed(s, { kind: "stop" }, { kind: "message", data: '{"type":"done"}' });
    expect(end.s.phase).toBe("done");
    expect(end.close).toBe(true);
    expect(liveText(end.s).committed).toBe("查一下下周五去杭州");
  });
  test("errors and closes fail; a close after every final counts as done", () => {
    expect(feed(initialLive("zh"), { kind: "open" }, { kind: "message", data: '{"type":"error","code":"busy","message":"busy"}' }).s).toMatchObject({ phase: "failed", error: { code: "busy" } });
    expect(feed(initialLive("zh"), { kind: "open" }, { kind: "closed", code: 1013 }).s.phase).toBe("failed");
    const ok = feed(initialLive("zh"), { kind: "open" }, { kind: "message", data: '{"type":"ready"}' }, { kind: "message", data: '{"type":"final","segment_id":0,"text":"好"}' }, { kind: "stop" }, { kind: "closed", code: 1000 });
    expect(ok.s.phase).toBe("done");
    expect(feed(initialLive("zh"), { kind: "message", data: "not json" }).s.phase).toBe("connecting");
  });
  test("oversized frames are dropped; cancel sends cancel and closes", () => {
    expect(feed(initialLive("zh"), { kind: "open" }, { kind: "frame", data: frame(FRAME_BYTES + 2) }).s.pending).toHaveLength(0);
    const c = feed(initialLive("zh"), { kind: "open" }, { kind: "cancel" });
    expect(c.sent.at(-1)).toBe('{"type":"cancel"}');
    expect(c.close).toBe(true);
  });
  test("the fallback decision", () => {
    expect(fallbackDecision({ phase: "done" }, 100)).toBe("live");
    expect(fallbackDecision({ phase: "failed" }, 100)).toBe("clip");
    expect(fallbackDecision({ phase: "stopping" }, 100)).toBe("clip");
    expect(fallbackDecision({ phase: "failed" }, 0)).toBe("none");
  });
  test("joining words: Chinese runs together, English gets a space", () => {
    expect(joinText("查一下", "下周五")).toBe("查一下下周五");
    expect(joinText("Find trains", "to Hangzhou")).toBe("Find trains to Hangzhou");
    expect(joinText("", " x ")).toBe("x");
  });
});

describe("speech against the fake Space", () => {
  const stream = async (s: SpeechSession, frames: number) => {
    await s.start();
    for (let i = 0; i < frames; i++) {
      s.frame(frame());
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  test("/api/voice says whether speech works; a 404 means no", async () => {
    fake = startFakeSpace();
    expect(await voiceStatus(clientOf(fake))).toEqual({ transcribe: true });
    fake.stop();
    fake = startFakeSpace({ speech: "none" });
    expect(await voiceStatus(clientOf(fake))).toEqual({ transcribe: false });
    fake.stop();
    fake = startFakeSpace({ mode: "unsupported" });
    expect(await voiceStatus(clientOf(fake))).toEqual({ transcribe: false });
  });
  test("live: the words as they come, then the whole text; the bearer goes on the socket, the origin is the Space's", async () => {
    fake = startFakeSpace({ framesPerPartial: 3 });
    const seen: string[] = [];
    const s = new SpeechSession(clientOf(fake, "secret-1"), "zh", platformSocket, { onText: (c, t) => seen.push(c + t) });
    await stream(s, 20);
    const r = await s.finish();
    expect(r).toEqual({ ok: true, data: { text: FAKE_HEARD.zh.join(""), via: "live" } });
    expect(seen.length).toBeGreaterThan(2);
    expect(fake.live[0]).toMatchObject({ start: { type: "start", format: "pcm_s16le", sample_rate: 16000, channels: 1, language: "zh" }, audioBytes: 20 * FRAME_BYTES, stopped: true, auth: "Bearer secret-1", origin: fake.url });
  });
  test("no live route: the recording goes as one clip to /api/voice/transcribe", async () => {
    fake = startFakeSpace({ speech: "clip" });
    const s = new SpeechSession(clientOf(fake), "en", platformSocket, {}, 2_000);
    await stream(s, 5);
    const r = await s.finish();
    expect(r).toEqual({ ok: true, data: { text: FAKE_HEARD.en.join(""), via: "clip" } });
    const call = fake.calls.find((c) => c.path === "/api/voice/transcribe")!;
    expect(call.body).toEqual({ file: 44 + 5 * FRAME_BYTES, language: "en" });
    expect(call.auth).toBe("Bearer tok");
  });
  test("cancel: the Space is told and nothing is transcribed", async () => {
    fake = startFakeSpace();
    const s = new SpeechSession(clientOf(fake), "zh", platformSocket);
    await stream(s, 3);
    s.cancel();
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.live[0]!.cancelled).toBe(true);
    expect(fake.calls.some((c) => c.path === "/api/voice/transcribe")).toBe(false);
  });
});

describe("sending", () => {
  test("a new thing; the same id again answers the first order", async () => {
    fake = startFakeSpace();
    const c = clientOf(fake);
    const r = await sendOrder(c, { text: "  查一下高铁  ", id: "u-1", via: "voice" });
    expect(r.ok && r.data).toMatchObject({ label: "Order #900", created: true });
    expect(fake.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/orders", body: { text: "查一下高铁", id: "u-1", via: "voice" } });
    const again = await sendOrder(c, { text: "查一下高铁", id: "u-1", via: "voice" });
    expect(again.ok && again.data).toMatchObject({ orderId: 900, created: false });
  });
  test("a follow-up goes into the topic; a deleted topic makes a new thing", async () => {
    fake = startFakeSpace();
    const c = clientOf(fake);
    const r = await sendOrder(c, { text: "再加一趟", id: "u-2", via: "type", topic: 12 });
    expect(r.ok && r.data.topic).toBe(12);
    const gone = await sendOrder(c, { text: "再加一趟", id: "u-3", via: "type", topic: 999 });
    expect(gone.ok && gone.data.topic).not.toBe(999);
    expect(fake.calls.filter((x) => x.path === "/api/orders").map((x) => (x.body as { topic?: number }).topic)).toEqual([12, 999, undefined]);
  });
  test("a 5xx is retried once with the same id", async () => {
    fake = startFakeSpace({ ordersStatus: 500 });
    const r = await sendOrder(clientOf(fake), { text: "x", id: "u-4", via: "type" });
    expect(r.ok).toBe(true);
    const posts = fake.calls.filter((x) => x.path === "/api/orders");
    expect(posts.map((x) => (x.body as { id: string }).id)).toEqual(["u-4", "u-4"]);
  });
  test("a Space without Orders says unsupported; signin and offline come through", async () => {
    fake = startFakeSpace({ mode: "unsupported" });
    expect(await sendOrder(clientOf(fake), { text: "x", id: "u", via: "type" })).toMatchObject({ ok: false, problem: { kind: "unsupported" } });
    fake.stop();
    fake = startFakeSpace({ mode: "signin" });
    expect(await sendOrder(clientOf(fake), { text: "x", id: "u", via: "type" })).toMatchObject({ ok: false, problem: { kind: "signin" } });
    const off = new SpaceClient({ baseUrl: "http://127.0.0.1:9", bearer: async () => undefined, local: true });
    expect(await sendOrder(off, { text: "x", id: "u", via: "type" })).toMatchObject({ ok: false });
  });
});

describe("catalog", () => {
  test("tasks and their switch", async () => {
    fake = startFakeSpace();
    const cat = new CatalogService(clientOf(fake));
    const r = await cat.tasks();
    expect(r.ok && r.data.length).toBe(6);
    expect(await cat.setTaskEnabled("core:workdays", true)).toEqual({ ok: true, data: true });
    expect(fake.calls.at(-1)).toMatchObject({ method: "PATCH", path: "/api/tasks/core%3Aworkdays", body: { enabled: true }, auth: "Bearer tok" });
    const again = await cat.tasks();
    expect(again.ok && again.data.find((x) => x.id === "core:workdays")?.enabled).toBe(true);
  });
  test("apps: localized, hidden left out, icons as data URLs, opened by id only", async () => {
    fake = startFakeSpace();
    const cat = new CatalogService(clientOf(fake));
    const r = await cat.apps("zh");
    expect(r.ok).toBe(true);
    const tiles = r.ok ? r.data : [];
    expect(tiles.map((x) => x.title).sort()).toEqual(["AI 用量", "待办", "文档架", "日历", "笔记"].sort());
    const todo = tiles.find((x) => x.id === "todo")!;
    expect(todo.icon?.kind).toBe("image");
    expect(todo.icon?.kind === "image" && todo.icon.src.startsWith("data:image/svg+xml;base64,")).toBe(true);
    expect(tiles.find((x) => x.id === "calendar")!.icon).toEqual({ kind: "emoji", text: "📅" });
    expect(tiles.find((x) => x.id === "doc-shelf")!.openable).toBe(false);
    expect(cat.addressOf("todo")).toBe(`${fake.url}/apps/todo/?lang=zh&accent=111112.f2f2f3`);
    expect(cat.addressOf("secret")).toBeUndefined();
    // The tunnelled app opens on its own loopback server, the Space being on this computer.
    expect(cat.addressOf("ai-usage")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?lang=zh&accent=111112\.f2f2f3$/);
  });
  test("401, 404 and offline as phase 1 says them", async () => {
    fake = startFakeSpace({ mode: "signin" });
    expect(await new CatalogService(clientOf(fake)).tasks()).toMatchObject({ ok: false, problem: { kind: "signin" } });
    fake.stop();
    fake = startFakeSpace({ mode: "unsupported" });
    expect(await new CatalogService(clientOf(fake)).apps("en")).toMatchObject({ ok: false, problem: { kind: "unsupported" } });
    const off = new CatalogService(new SpaceClient({ baseUrl: "http://127.0.0.1:9", bearer: async () => undefined, local: true }));
    const r = await off.tasks();
    expect(r.ok).toBe(false);
  });
});

describe("settings", () => {
  test("defaults, and a broken or partial file never throws", () => {
    expect(parseSettings(undefined)).toEqual(DEFAULTS);
    expect(parseSettings("{not json")).toEqual(DEFAULTS);
    expect(parseSettings("[1,2]")).toEqual(DEFAULTS);
    const s = parseSettings(JSON.stringify({ theme: "dark", pressMode: "sideways", hotkey: "K", language: "en", future: 1 }));
    expect(s).toMatchObject({ theme: "dark", pressMode: "hold", hotkey: "Alt+Space", language: "en" });
    expect(parseSettings(serializeSettings(s))).toEqual(s);
  });
  test("a remote Space: https, or http only to this machine", () => {
    expect(checkRemoteUrl("https://space.example.com/")).toEqual({ ok: true, url: "https://space.example.com" });
    expect(checkRemoteUrl("http://127.0.0.1:8700")).toEqual({ ok: true, url: "http://127.0.0.1:8700" });
    expect(checkRemoteUrl("http://space.example.com")).toEqual({ ok: false, reason: "https-required" });
    expect(checkRemoteUrl("https://u:p@space.example.com")).toEqual({ ok: false, reason: "invalid" });
    expect(checkRemoteUrl("ftp://x")).toEqual({ ok: false, reason: "invalid" });
    expect(parseSettings(JSON.stringify({ space: { kind: "remote", url: "http://evil.example" } })).space).toEqual({ kind: "local" });
  });
  test("device credentials", () => {
    expect(isDeviceCredential("spd_abcdefghijklmnop1234")).toBe(true);
    expect(isDeviceCredential("abcdefghijklmnop1234")).toBe(false);
    expect(isDeviceCredential("spd_short")).toBe(false);
  });
  test("patches: one valid field at a time, unknown keys refused", () => {
    expect(applyPatch(DEFAULTS, { theme: "dark" })?.theme).toBe("dark");
    expect(applyPatch(DEFAULTS, { theme: "purple" })).toBeNull();
    expect(applyPatch(DEFAULTS, { space: { kind: "remote", url: "https://x" } })).toBeNull();
    expect(applyPatch(DEFAULTS, {})).toBeNull();
    expect(applyPatch(DEFAULTS, null)).toBeNull();
    expect(applyPatch(DEFAULTS, { reviewBeforeSend: "yes" })).toBeNull();
  });
  test("languages", () => {
    expect(speechLanguageOf({ speechLanguage: "ui" }, "en")).toBe("en");
    expect(speechLanguageOf({ speechLanguage: "ja" }, "zh")).toBe("ja");
    expect(uiLanguages({ language: "system" }, ["fr-FR", "zh-CN"])).toEqual(["fr-FR", "zh-CN"]);
    expect(uiLanguages({ language: "en" }, ["zh-CN"])).toEqual(["en"]);
  });
  test("the store writes every change and tells its listeners", async () => {
    let disk: string | undefined;
    const store = new SettingsStore({ read: async () => disk, write: async (t) => void (disk = t) });
    expect(await store.load()).toEqual(DEFAULTS);
    const seen: string[] = [];
    store.onChange((s, prev) => seen.push(`${prev.theme}->${s.theme}`));
    await store.set({ ...store.get(), theme: "light" });
    expect(JSON.parse(disk!).theme).toBe("light");
    expect(seen).toEqual(["system->light"]);
    const failing = new SettingsStore({ read: async () => Promise.reject(new Error("ENOENT")), write: async () => {} });
    expect(await failing.load()).toEqual(DEFAULTS);
  });
});

describe("the Space the settings name", () => {
  const local = async () => ({ baseUrl: "http://127.0.0.1:8700", bearer: async () => "operator", local: true });
  test("this computer by default; a remote one with its decrypted credential", async () => {
    let space: { kind: "local" } | { kind: "remote"; url: string; credential?: string } = { kind: "local" };
    const src = settingsSource({ env: {}, space: () => space, decrypt: (s) => (s === "sealed" ? "spd_secret" : undefined), local });
    expect((await src()).baseUrl).toBe("http://127.0.0.1:8700");
    space = { kind: "remote", url: "https://space.example.com", credential: "sealed" };
    const c = await src();
    expect(c).toMatchObject({ baseUrl: "https://space.example.com", local: false });
    expect(await c.bearer()).toBe("spd_secret");
    space = { kind: "remote", url: "https://space.example.com" };
    expect(await (await src()).bearer()).toBeUndefined();
  });
  test("AI_SPACE_URL in the environment wins", async () => {
    const src = settingsSource({ env: { AI_SPACE_URL: "http://127.0.0.1:8790" }, space: () => ({ kind: "remote", url: "https://x" }), decrypt: () => undefined, local });
    expect((await src()).baseUrl).toBe("http://127.0.0.1:8700");
  });
});

describe("launch at login (dry seams only)", () => {
  test("the dry item records and registers nothing", async () => {
    const d = new DryLoginItem();
    expect(await d.set(true)).toEqual({ ok: true });
    expect(await d.get()).toBe(true);
    expect(d.calls).toEqual([true]);
    expect(d.dry).toBe(true);
  });
  test("Electron's item: Windows starts hidden, macOS reads its own flag", async () => {
    const calls: unknown[] = [];
    const app = { getLoginItemSettings: () => ({ openAtLogin: false }), setLoginItemSettings: (o: unknown) => void calls.push(o) };
    await new ElectronLoginItem(app, "win32").set(true);
    await new ElectronLoginItem(app, "darwin").set(false);
    expect(calls).toEqual([{ openAtLogin: true, args: [HIDDEN_FLAG] }, { openAtLogin: false }]);
    const throwing = { ...app, setLoginItemSettings: () => { throw new Error("no"); } };
    expect(await new ElectronLoginItem(throwing, "darwin").set(true)).toEqual({ ok: false, message: "no" });
  });
  test("Linux: an autostart file, quoted, started hidden", async () => {
    const files = new Map<string, string>();
    const fs = { write: async (p: string, t: string) => void files.set(p, t), remove: async (p: string) => void files.delete(p), exists: async (p: string) => files.has(p) };
    const item = new AutostartLoginItem({ configHome: "/home/x/.config", executable: "ai-space", name: "AI Space", exec: "/opt/AI Space/ai-space" }, fs);
    await item.set(true);
    expect(await item.get()).toBe(true);
    const text = files.get("/home/x/.config/autostart/ai-space.desktop")!;
    expect(text).toContain('Exec="/opt/AI Space/ai-space" --hidden');
    expect(text).toBe(autostartEntry({ name: "AI Space", exec: "/opt/AI Space/ai-space" }));
    await item.set(false);
    expect(await item.get()).toBe(false);
  });
});

describe("the capsule's flow", () => {
  type Harness = { flow: CapsuleFlow; views: CapsuleView[]; shown: boolean[]; hides: number; sent: unknown[]; tries: TryView[]; speech: FakeSpeechCtl; resets: number };
  type FakeSpeechCtl = { frames: number; cancelled: boolean; started: boolean; result: { ok: true; data: { text: string; via: "live" } } | { ok: false; problem: { kind: "error"; message: string } }; events?: Parameters<FlowDeps["speech"]>[1] };
  const harness = (o: { voice?: Awaited<ReturnType<FlowDeps["voice"]>>; review?: boolean; send?: FlowDeps["send"]; followUp?: { topic: number; title: string } | null } = {}): Harness => {
    const h = { views: [], shown: [], hides: 0, sent: [], tries: [], resets: 0, speech: { frames: 0, cancelled: false, started: false, result: { ok: true, data: { text: "查一下高铁", via: "live" } } } } as unknown as Harness;
    let n = 0;
    h.flow = new CapsuleFlow(
      {
        push: (v) => h.views.push(v),
        show: (f) => h.shown.push(f),
        hide: () => h.hides++,
        speech: (_lang, events) => {
          h.speech.events = events;
          const s: SpeechLike = {
            start: async () => void (h.speech.started = true),
            frame: () => void h.speech.frames++,
            finish: async () => h.speech.result,
            cancel: () => void (h.speech.cancelled = true),
          };
          return s;
        },
        voice: async () => o.voice ?? null,
        send: o.send ?? (async (req) => (h.sent.push(req), { ok: true, data: { orderId: 1, label: "Order #1", topic: 5, created: true } })),
        followUp: () => o.followUp ?? null,
        settings: () => ({ reviewBeforeSend: !!o.review, pressMode: "hold", keyLabel: "⌥ Space", speechLanguage: "zh", microphone: "" }),
        onSent: () => {},
        onTry: (v) => h.tries.push(v),
        resetKeys: () => h.resets++,
        uuid: () => `id-${++n}`,
      },
      { tailMs: 0, notHeardMs: 20, maxListenMs: 200 },
    );
    return h;
  };
  const phase = (h: Harness) => h.flow.state.phase;
  const tick = () => new Promise((r) => setTimeout(r, 5));

  test("hold, speak, let go: the words are sent and the capsule closes", async () => {
    const h = harness();
    h.flow.start();
    await tick();
    expect(phase(h)).toBe("listening");
    expect(h.shown[0]).toBe(false); // listening does not take focus
    h.flow.frame(frame());
    h.speech.events?.onText?.("查一下", "高铁");
    expect(h.flow.state).toMatchObject({ text: "查一下", tentative: "高铁" });
    await h.flow.finish();
    expect(h.sent).toEqual([{ text: "查一下高铁", id: "id-1", via: "voice" }]);
    expect(phase(h)).toBe("hidden");
    expect(h.views.some((v) => v.phase === "sending")).toBe(true);
  });
  test("a tap opens typing; Enter sends it typed", async () => {
    const h = harness();
    h.flow.start();
    h.flow.tap();
    expect(h.flow.state).toMatchObject({ phase: "typing", typingReason: "tap" });
    expect(h.speech.cancelled).toBe(true);
    await h.flow.submit("  记一下周五交报告 ");
    expect(h.sent).toEqual([{ text: "记一下周五交报告", id: "id-1", via: "type" }]);
  });
  test("no speech on the Space: typing, with the reason", async () => {
    const h = harness({ voice: "no-speech" });
    h.flow.start();
    await tick();
    expect(h.flow.state).toMatchObject({ phase: "typing", typingReason: "no-speech" });
    expect(h.shown.at(-1)).toBe(true);
  });
  test("the review: shown, editable, confirmed", async () => {
    const h = harness({ review: true });
    h.flow.start();
    await h.flow.finish();
    expect(h.flow.state).toMatchObject({ phase: "review", text: "查一下高铁" });
    expect(h.sent).toHaveLength(0);
    await h.flow.submit("查一下下周五的高铁");
    expect((h.sent[0] as { text: string }).text).toBe("查一下下周五的高铁");
    expect((h.sent[0] as { via: string }).via).toBe("voice");
  });
  test("a failed send keeps the words; the retry reuses the id", async () => {
    let fail = true;
    const sent: unknown[] = [];
    const h = harness({ send: async (req) => (sent.push(req), fail ? { ok: false, problem: { kind: "error", message: "database is locked", status: 500 } } : { ok: true, data: { orderId: 2, label: "Order #2", topic: 6, created: true } }) });
    h.flow.openTyping("把周报发了");
    await h.flow.submit("把周报发了");
    expect(h.flow.state).toMatchObject({ phase: "error", error: "send-failed", text: "把周报发了", detail: "database is locked" });
    fail = false;
    await h.flow.submit("把周报发了");
    expect(sent.map((x) => (x as { id: string }).id)).toEqual(["id-1", "id-1"]);
    expect(phase(h)).toBe("hidden");
  });
  test("a Space without Orders says so in the capsule", async () => {
    const h = harness({ send: async () => ({ ok: false, problem: { kind: "unsupported" } }) });
    h.flow.openTyping("x");
    await h.flow.submit("x");
    expect(h.flow.state).toMatchObject({ phase: "error", error: "unsupported", text: "x" });
  });
  test("nothing heard: says so and closes by itself", async () => {
    const h = harness();
    h.speech.result = { ok: true, data: { text: " ", via: "live" } };
    h.flow.start();
    await h.flow.finish();
    expect(h.flow.state).toMatchObject({ phase: "error", error: "not-heard" });
    await new Promise((r) => setTimeout(r, 40));
    expect(phase(h)).toBe("hidden");
  });
  test("Esc cancels the speech and closes", () => {
    const h = harness();
    h.flow.start();
    h.flow.cancel();
    expect(h.speech.cancelled).toBe(true);
    expect(phase(h)).toBe("hidden");
  });
  test("90 s cap: listening finishes by itself", async () => {
    const h = harness();
    h.flow.start();
    await new Promise((r) => setTimeout(r, 260));
    expect(h.sent).toHaveLength(1);
  });
  test("a follow-up goes into the thing the window shows", async () => {
    const h = harness({ followUp: { topic: 12, title: "杭州高铁" } });
    h.flow.start();
    expect(h.flow.state.followUp).toBe("杭州高铁");
    await h.flow.finish();
    expect(h.sent[0]).toMatchObject({ topic: 12 });
  });
  test("试一下 sends nothing and reports what was heard", async () => {
    const h = harness();
    h.flow.start({ trying: true });
    expect(h.flow.state.trying).toBe(true);
    await h.flow.finish();
    expect(h.sent).toHaveLength(0);
    expect(h.tries.at(-1)).toMatchObject({ done: true, text: "查一下高铁" });
  });
  test("the microphone refused on the page: typing", () => {
    const h = harness();
    h.flow.start();
    h.flow.micFailed("denied");
    expect(h.flow.state).toMatchObject({ phase: "typing", typingReason: "mic-denied" });
  });
  test("speech failed: an error that offers typing", async () => {
    const h = harness();
    h.speech.result = { ok: false, problem: { kind: "error", message: "no_provider" } };
    h.flow.start();
    await h.flow.finish();
    expect(h.flow.state).toMatchObject({ phase: "error", error: "speech-failed" });
  });
});
