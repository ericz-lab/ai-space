/**
 * The fake Space's speech and capture routes (dev/fake-space.ts answers them through here), for
 * voice in any app (src/main/features/voice.ts):
 *
 *   GET  /api/voice                  { ok, transcribe }: false when `speech` is "none"
 *   WS   /api/voice/realtime          the live protocol (docs/speech.md#live-protocol), scripted:
 *                                    `loading`, `ready`, a partial every few frames, a final every
 *                                    other one, the open segment final and `done` on `stop`. Refused
 *                                    (403) when an Origin other than the Space's is sent, 503 when
 *                                    `speech` is "clip" (a provider without a live socket)
 *   POST /api/voice/transcribe       multipart `file` + `language` → { ok, text }
 *   POST /api/voice/corrections      { text } → { ok, edits }: `edits`, 404 when null (an earlier Space)
 *   GET  /api/capture                the targets (docs/events.md#capture): Orders (text, image) and
 *                                    Notes (text); `targets` sets others (`captureTargets(n)`)
 *   POST /api/capture/text?to=       { text, via, id } → { ok, url, label }; a repeated id answers the first; an app's
 *                                    url is relative to its own page (`/?look=12`), Orders' to the Space
 *   POST /api/capture/image?to=      multipart file, text, via, id; 404 for a target without `image`
 *
 * `captureFail` answers the next capture calls with those statuses (0 drops the connection).
 */
import type { Server, ServerWebSocket } from "bun";

export type LiveRec = { start: Record<string, unknown> | null; audioBytes: number; stopped: boolean; cancelled: boolean; origin: string | null; cookie: boolean; ua: string };
export type NoteRec = { route: "text" | "image"; to: string; text: string; via: string; id: string; file?: number; fileType?: string };

export type VoiceState = {
  speech: "live" | "clip" | "none";
  live: LiveRec[];
  clips: { bytes: number; language: string | null }[];
  notes: NoteRec[];
  captureFail: number[];
  /** What the Space offers (`captureTargets`). */
  targets: FakeTarget[];
  /** No targets at all (an older Space, or no app takes notes). */
  noTargets: boolean;
  /** Frames between partials. */
  framesPerPartial: number;
  /** What is heard instead of `FAKE_HEARD`, and that corrections said in it are made. */
  heard: string[] | null;
  /** What is heard segment by segment as its results come, the last one final; one every `framesPerPartial`. */
  results: string[][] | null;
  corrections: boolean;
  /** What its model names as corrections, after `editsMs`. */
  edits: unknown[] | null;
  editsMs: number;
};

/** A live socket's data; `kind` lets dev/fake-space.ts tell it from its own sockets in one handler. */
export type WsData = { kind: "realtime"; i: number; rec: LiveRec; lang: "zh" | "en"; frames: number; seg: number; text: string };

export const newVoiceState = (): VoiceState => ({ speech: "live", live: [], clips: [], notes: [], captureFail: [], targets: TARGETS, noTargets: false, framesPerPartial: 4, heard: null, results: null, corrections: false, edits: null, editsMs: 0 });

/** What the fake transcriber "hears", by the language of the `start`. */
export const FAKE_HEARD = {
  en: ["Book the train to Hangzhou on Friday", "and send me the plan"],
  zh: ["周五订去杭州的高铁", "把行程发我"],
};

export type FakeTarget = { id: string; app: string; capability: string; peer?: string; title: string; i18n: { zh: { title: string } }; kinds: string[] };

const TARGETS: FakeTarget[] = [
  { id: "space/order", app: "space", capability: "order", title: "Orders", i18n: { zh: { title: "口谕" } }, kinds: ["text", "image"] },
  { id: "notes/keep", app: "notes", capability: "keep", title: "Notes", i18n: { zh: { title: "笔记" } }, kinds: ["text"] },
];

/** Apps that take words with a picture, as Quick Order offers beside Orders: the package app Digest's first. */
const APP_TARGETS: FakeTarget[] = [
  { id: "digest/look-into", app: "digest", capability: "look-into", title: "Topic Researcher", i18n: { zh: { title: "选题调研" } }, kinds: ["text", "image"] },
  { id: "photos/clip", app: "photos", capability: "clip", title: "Reading Notes and Newspaper Clippings", i18n: { zh: { title: "读书笔记与剪报收藏夹" } }, kinds: ["text", "image"] },
  { id: "david/rivals/watch", app: "rivals", capability: "watch", peer: "david", title: "Competitor and Market Research Desk for the Whole Team", i18n: { zh: { title: "竞品与市场调研台（全团队共用的长期跟踪清单）" } }, kinds: ["text", "image"] },
];

/**
 * A Space where Quick Order has `n` places to go (1 to 4): Orders first, then apps; with a target
 * for words alone and, from 2, another machine's Orders, which it leaves out.
 */
export const captureTargets = (n: number): FakeTarget[] => [
  ...(n > 1 ? [{ ...TARGETS[0]!, id: "david/space/order", peer: "david" }, ...APP_TARGETS.slice(0, n - 1)] : []),
  ...TARGETS,
];

const json = (body: unknown, status = 200) => Response.json(body, { status });

/** What the routes need of the server: dev/fake-space.ts's, whose sockets carry other data beside `WsData`. */
type VoiceServer = { upgrade(req: Request, o: { data: WsData }): boolean; timeout?: Server<WsData>["timeout"] };

/** The route's answer, "upgraded" for the live socket, or undefined when it is not one of these. */
export async function voiceRoute(req: Request, srv: VoiceServer, st: VoiceState, spaceUrl: string, cookie: boolean): Promise<Response | "upgraded" | undefined> {
  const u = new URL(req.url);
  const path = u.pathname;
  if (path === "/api/voice" && req.method === "GET") return json({ ok: true, transcribe: st.speech !== "none" });
  if (path === "/api/voice/realtime") {
    const origin = req.headers.get("origin");
    if (origin && origin !== spaceUrl) return json({ ok: false, error: "forbidden origin" }, 403);
    if (st.speech !== "live") return json({ ok: false, error: "no live transcription", code: "unavailable" }, 503);
    const rec: LiveRec = { start: null, audioBytes: 0, stopped: false, cancelled: false, origin, cookie, ua: req.headers.get("user-agent") ?? "" };
    st.live.push(rec);
    if (srv.upgrade(req, { data: { kind: "realtime", i: st.live.length - 1, rec, lang: "en", frames: 0, seg: 0, text: "" } })) return "upgraded";
    return json({ ok: false, error: "upgrade failed" }, 400);
  }
  if (path === "/api/voice/transcribe" && req.method === "POST") {
    if (st.speech === "none") return json({ ok: false, error: "no speech provider" }, 503);
    const form = await req.formData().catch(() => null);
    const file = form?.get("file");
    const language = (form?.get("language") as string | null) ?? null;
    const bytes = file instanceof Blob ? file.size : 0;
    st.clips.push({ bytes, language });
    const heard = FAKE_HEARD[language === "zh" ? "zh" : "en"];
    return json({ ok: true, text: bytes > 44 + 3200 ? heard.join(language === "zh" ? "" : " ") : "" });
  }
  if (path === "/api/voice/corrections" && req.method === "POST") {
    await Bun.sleep(st.editsMs);
    return st.edits ? json({ ok: true, edits: st.edits }) : json({ ok: false, error: "not found" }, 404);
  }
  if (path === "/api/capture" && req.method === "GET") {
    const t = st.noTargets ? [] : st.targets;
    return json({ ok: true, image: true, targets: t.filter((x) => x.kinds.includes("image")), text: true, textTargets: t.filter((x) => x.kinds.includes("text")) });
  }
  const cap = /^\/api\/capture\/(text|image)$/.exec(path);
  if (cap && req.method === "POST") {
    const fail = st.captureFail.shift();
    if (fail === 0) {
      // A dropped connection: the client sees a network error.
      srv.timeout?.(req, 1);
      return new Promise<Response>(() => {});
    }
    if (fail) return json({ ok: false, error: fail === 404 ? "not a target" : fail === 413 ? "too large" : "database is locked" }, fail);
    const to = u.searchParams.get("to") ?? "";
    const target = st.targets.find((x) => x.id === to);
    const kind = cap[1] as "text" | "image";
    if (!target || !target.kinds.includes(kind)) return json({ ok: false, error: "not a target" }, 404);
    if (req.headers.get("origin") !== spaceUrl) return json({ ok: false, error: "forbidden origin" }, 403);
    let rec: NoteRec;
    if (kind === "text") {
      const b = (await req.json().catch(() => null)) as { text?: unknown; via?: unknown; id?: unknown } | null;
      if (!b || typeof b.text !== "string" || !b.text.trim() || typeof b.id !== "string") return json({ ok: false, error: "text and id required" }, 400);
      rec = { route: "text", to, text: b.text, via: String(b.via ?? ""), id: b.id };
    } else {
      const form = await req.formData().catch(() => null);
      const file = form?.get("file");
      if (!(file instanceof Blob) || !String(form?.get("text") ?? "").trim()) return json({ ok: false, error: "file and text required" }, 400);
      rec = { route: "image", to, text: String(form?.get("text")), via: String(form?.get("via") ?? ""), id: String(form?.get("id") ?? ""), file: file.size, fileType: file.type };
    }
    const first = st.notes.findIndex((n) => n.id === rec.id);
    if (first < 0) st.notes.push(rec);
    const n = (first < 0 ? st.notes.length : first + 1) + 11;
    if (target.id === "space/order") return json({ ok: true, url: `/#order=${n}`, label: `Order #${n}` });
    return json({ ok: true, url: `/?look=${n}`, label: `Note #${n}` });
  }
  return undefined;
}

/** The live socket's script. */
export function voiceSocket(st: VoiceState) {
  return {
    message(ws: ServerWebSocket<WsData>, msg: string | Buffer) {
      const d = ws.data;
      // Its own record, not st.live[d.i]: a test that resets the state may still have a socket of the last one open.
      const rec = d.rec;
      if (typeof msg === "string") {
        const m = JSON.parse(msg) as { type?: string; language?: string };
        if (m.type === "start") {
          rec.start = m;
          d.lang = m.language === "zh" ? "zh" : "en";
          ws.send(JSON.stringify({ type: "loading" }));
          setTimeout(() => ws.send(JSON.stringify({ type: "ready", sample_rate: 16000, max_seconds: 90, max_frame_bytes: 3200, corrections: st.corrections })), 30);
        } else if (m.type === "stop") {
          rec.stopped = true;
          if (d.text) ws.send(JSON.stringify({ type: "final", segment_id: d.seg, text: d.text }));
          ws.send(JSON.stringify({ type: "done" }));
          ws.close(1000);
        } else if (m.type === "cancel") {
          rec.cancelled = true;
          ws.close(1000);
        }
        return;
      }
      rec.audioBytes += msg.byteLength;
      d.frames++;
      if (st.results) {
        const parts = st.results[d.seg];
        if (!parts || d.frames % st.framesPerPartial !== 0) return;
        const at = parts.indexOf(d.text) + 1;
        const last = at >= parts.length - 1;
        d.text = parts[at]!;
        ws.send(JSON.stringify({ type: last ? "final" : "partial", segment_id: d.seg, text: d.text }));
        if (last) {
          d.seg++;
          d.text = "";
        }
        return;
      }
      const heard = st.heard ?? FAKE_HEARD[d.lang];
      if (d.frames % st.framesPerPartial === 0 && d.seg < heard.length) {
        d.text = heard[d.seg]!;
        ws.send(JSON.stringify({ type: "partial", segment_id: d.seg, text: d.text }));
        if (d.frames % (st.framesPerPartial * 2) === 0) {
          ws.send(JSON.stringify({ type: "final", segment_id: d.seg, text: d.text }));
          d.seg++;
          d.text = "";
        }
      }
    },
  };
}
