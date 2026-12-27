import { describe, expect, test } from "bun:test";
import { parseProvidersYaml } from "./config.ts";
import { GeminiAdapter } from "./gemini.ts";
import { openLive } from "./live.ts";
import { SpeechService } from "./service.ts";
import { SpeechStore } from "./store.ts";
import type { GeminiSpec, SpeechAdapter } from "./types.ts";

/**
 * `openLive`: a live session from inside this process, through live.ts's relay, so the choice of provider, the
 * fallback when a socket never opens, the terms and the ledger row are those of `/api/speech/live`.
 */

/** Calls `fn` on a later turn, as a socket's events come. */
const later = (fn: () => void) => setTimeout(fn, 0);
/** Waits until `done`: a machine busy with the other test files may take its time. What never comes fails at the expectation after it. */
const until = async (done: () => boolean) => {
  for (const end = Date.now() + 3000; !done() && Date.now() < end; ) await Bun.sleep(1);
};

/** A provider socket that speaks the Space's protocol: a partial per frame, a final and done on stop. */
class SpaceSocket {
  binaryType = "";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  got: unknown[] = [];
  bytes = 0;
  constructor(opens: boolean) {
    later(() => (opens ? this.onopen?.() : this.onclose?.({ code: 1006, reason: "" })));
  }
  private say(e: unknown) {
    this.onmessage?.({ data: JSON.stringify(e) });
  }
  send(data: string | Uint8Array) {
    if (typeof data !== "string") {
      this.bytes += data.byteLength;
      return this.say({ type: "partial", segment_id: 0, text: `heard ${this.bytes}` });
    }
    const m = JSON.parse(data);
    this.got.push(m);
    if (m.type === "start") this.say({ type: "ready", sample_rate: 16000, max_seconds: 60, max_frame_bytes: 3200 });
    if (m.type === "stop") {
      this.say({ type: "final", segment_id: 0, text: "你好", language: "zh" });
      this.say({ type: "done" });
      later(() => this.onclose?.({ code: 1000, reason: "done" }));
    }
  }
  close() {}
}

function gpu(opens = true): SpeechAdapter & { sockets: SpaceSocket[] } {
  const sockets: SpaceSocket[] = [];
  return {
    name: "gpu", kind: "speech-server", capabilities: new Set(["transcribe", "live", "speak"]), selfHosted: true, limits: {}, sockets,
    state: () => ({ where: "gpu", machine: "", located: true }),
    live: () => ({ url: "", headers: {}, machine: "gpu-box", open: () => {
      const s = new SpaceSocket(opens);
      sockets.push(s);
      return s as unknown as WebSocket;
    } }),
  };
}

/** Gemini's upstream: opens (or not) later; answers the setup; `say` sends a message. */
type Up = { sent: Record<string, unknown>[]; say(m: unknown): void; drop(code: number, reason: string): void };
function gemini(mode: "ok" | "dead" | "refused") {
  const ups: Up[] = [];
  const spec: GeminiSpec = { name: "gemini", kind: "gemini", apiKeyEnv: "GEMINI_API_KEY", apiKey: "k", model: "gemini-transcribe-live-1", url: "wss://gemini.test/live" };
  const adapter = new GeminiAdapter(spec, {
    timing: { finalWaitMs: 30, staleDraftMs: 1000, setupTimeoutMs: 1000 },
    connect: () => {
      const ws = {
        binaryType: "",
        onopen: null as (() => void) | null,
        onmessage: null as ((e: { data: string }) => void) | null,
        onclose: null as ((e: { code: number; reason: string }) => void) | null,
        onerror: null,
        send(data: string) {
          const m = JSON.parse(data);
          up.sent.push(m);
          if (m.setup) later(() => (mode === "refused" ? up.drop(1008, "API key not valid. Please pass a valid API key.") : up.say({ setupComplete: {} })));
          if (m.realtimeInput?.audio) up.say({ serverContent: { interimInputTranscription: { text: "打开 浏览" } } });
          if (m.realtimeInput?.audioStreamEnd) later(() => up.say({ serverContent: { inputTranscription: { text: "打开浏览器。" } } }));
        },
        close() {},
      };
      const up: Up = { sent: [], say: (m) => ws.onmessage?.({ data: JSON.stringify(m) }), drop: (code, reason) => ws.onclose?.({ code, reason }) };
      ups.push(up);
      later(() => (mode === "dead" ? ws.onclose?.({ code: 1006, reason: "" }) : ws.onopen?.()));
      return ws as unknown as WebSocket;
    },
  });
  return { adapter, ups };
}

const YAML = "speech:\n  default: { asr: gpu, tts: gpu, live: gemini }\n  providers:\n    gpu: { kind: speech-server, url: 'http://127.0.0.1:9', apiKeyEnv: T }\n    gemini: { kind: gemini }\n  fallback: { live: [gpu] }\n  terms: [ai-space, skill]\n";
const CALLER = { app: "space", tag: "livedesk" };

function setup(adapters: SpeechAdapter[], yaml = YAML) {
  const { config } = parseProvidersYaml(yaml, { T: "t", GEMINI_API_KEY: "k" });
  const store = new SpeechStore(":memory:");
  return { service: new SpeechService({ config, adapters, store, log: () => {} }), store };
}

function client(service: SpeechService, start = { language: "zh-CN" }) {
  const events: Record<string, unknown>[] = [];
  let closed: [number, string] | undefined;
  const live = openLive({ service, caller: CALLER, start, onEvent: (e) => events.push(e), onClose: (code, reason) => (closed = [code, reason]) });
  return { live, events, get closed() { return closed; }, types: () => events.map((e) => e.type) };
}

describe("openLive", () => {
  test("through gemini: the start with the Space's terms, frames of at most 100 ms, partials, the final, done, one ledger row", async () => {
    const g = gemini("ok");
    const { service, store } = setup([gpu(), g.adapter]);
    const c = client(service);
    await until(() => c.types().includes("ready"));
    // 250 ms of audio: three frames, the last one short.
    c.live.send(new Uint8Array(8000));
    await until(() => g.ups[0]!.sent.length === 4);
    const up = g.ups[0]!;
    expect(up.sent[0]).toMatchObject({ setup: { inputAudioTranscription: { languageCodes: ["cmn-Hans-CN"], customVocabulary: ["ai-space", "skill"] } } });
    expect(up.sent.slice(1).map((m) => Buffer.from(String((m.realtimeInput as { audio: { data: string } }).audio.data), "base64").byteLength)).toEqual([3200, 3200, 1600]);
    c.live.stop();
    await until(() => !!c.closed);
    expect(c.events[0]).toEqual({ type: "ready", sample_rate: 16000, max_seconds: 600, max_frame_bytes: 3200, provider: "gemini" });
    expect(c.events.slice(1)).toEqual([{ type: "partial", segment_id: 0, text: "打开浏览" }, { type: "final", segment_id: 0, text: "打开浏览器。" }, { type: "done" }]);
    expect(c.closed).toEqual([1000, "done"]);
    expect(c.live.closed).toBe(true);
    expect(store.recent()).toEqual([expect.objectContaining({ app: "space", tag: "livedesk", capability: "live", provider: "gemini", kind: "gemini", status: "ok", audioSeconds: 0.25, chars: 6 })]);
  });

  test("gemini's socket never opens: the fallback answers, and the row says so", async () => {
    const g = gemini("dead");
    const local = gpu();
    const { service, store } = setup([local, g.adapter]);
    const c = client(service);
    c.live.send(new Uint8Array(3200));
    await until(() => c.types().includes("partial"));
    c.live.stop();
    await until(() => !!c.closed);
    expect(c.types()).toEqual(["ready", "partial", "final", "done"]);
    expect(c.events[0]).toMatchObject({ provider: "gpu" });
    expect(local.sockets[0]!.bytes).toBe(3200);
    expect(store.recent()[0]).toMatchObject({ provider: "gpu", status: "ok", fallbackFrom: "gemini", tries: 2 });
  });

  test("a refused key: an auth error and the close, the row an error, the cell's error an auth one", async () => {
    const g = gemini("refused");
    const { service, store } = setup([gpu(), g.adapter]);
    const c = client(service);
    await until(() => !!c.closed);
    expect(c.events).toEqual([{ type: "error", code: "auth", message: expect.stringContaining("API key not valid") }]);
    expect(c.closed?.[0]).toBe(4401);
    expect(store.recent()[0]).toMatchObject({ provider: "gemini", status: "error" });
    expect(service.cells().find((x) => x.provider === "gemini")).toMatchObject({ lastErrorKind: "auth" });
  });

  test("cancel: the provider's socket closed, the row written, nothing after", async () => {
    const g = gemini("ok");
    const { service, store } = setup([gpu(), g.adapter]);
    const c = client(service);
    await until(() => c.types().includes("ready"));
    c.live.send(new Uint8Array(3200));
    c.live.cancel();
    const n = c.events.length;
    c.live.send(new Uint8Array(3200));
    c.live.stop();
    await Bun.sleep(10);
    expect(c.events.length).toBe(n);
    expect(c.closed).toBeUndefined();
    expect(store.recent()).toEqual([expect.objectContaining({ provider: "gemini", status: "ok", audioSeconds: 0.1 })]);
  });

  test("no live provider: the Space's refusal as an error event and the close", async () => {
    const { service } = setup([gpu()], "speech:\n  providers:\n    gpu: { kind: openai-compatible }\n");
    const c = client(service);
    expect(c.events).toEqual([{ type: "error", code: "no_provider", message: expect.stringContaining("no live provider") }]);
    expect(c.closed?.[0]).toBe(4404);
  });
});
