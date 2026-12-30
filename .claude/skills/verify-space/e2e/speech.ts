/**
 * A stand-in speech server for the cases marked `speech: true` (docs/testing.md#adding-a-case): it speaks the
 * speech-server interface (docs/speech.md#the-interface) and hears the same sentence in whatever Chrome's
 * made-up microphone plays. A draft that stops halfway comes while the person speaks; what `stop` brings
 * depends on the voice language the case chose (Settings' `panel-voice-language`):
 *
 *   zh  the whole sentence, corrected, `LATE_MS` after the stop
 *   ko  an error, `LATE_MS` after the stop
 *   ja  nothing, ever
 *   en  as zh, and the person goes on speaking: a longer draft that revises the first comes `MORE_FRAMES` later
 *   auto  the link drops after the draft
 *
 * A clip is heard whole, in every language but `ko`, which fails there too.
 */
import { identityProof } from "../../../../src/space/speech/speech-server.ts";
import { fieldsOrNull } from "../../../../src/space/decode.ts";

export const SPEECH_TOKEN = "e2e-speech-token";
/** Long enough for a case to look at the box, and do something, before the last words arrive. */
export const LATE_MS = 1500;
const DRAFT = "主页是修改、提交，然后";
const MORE = "主页修改，提交，然后推送到";
const WHOLE = "主页修改，提交，然后推送到GitHub。";

/** Frames of 100 ms between the two drafts: long enough to write something in between. */
const MORE_FRAMES = 25;

type Hears = { language: string; frames: number };

export function startSpeech(): { url: string; stop(): void } {
  const server = Bun.serve<Hears>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/api/identity") return Response.json({ ok: true, app: "e2e-speech", proof: identityProof(SPEECH_TOKEN, url.searchParams.get("nonce") ?? "") });
      if (url.pathname === "/api/voices") return Response.json({ voices: [] });
      if (url.pathname === "/api/asr") {
        const language = String((await req.formData()).get("language") ?? "");
        return language === "ko" ? Response.json({ error: "the model stopped" }, { status: 500 }) : Response.json({ text: WHOLE, language: "zh", segments: [] });
      }
      if (url.pathname === "/api/asr/realtime" && srv.upgrade(req, { data: { language: "", frames: 0 } })) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      message(ws, m) {
        const say = (event: Record<string, unknown>) => void ws.send(JSON.stringify(event));
        if (typeof m !== "string") {
          if (++ws.data.frames === 3) say({ type: "partial", segment_id: 0, text: DRAFT });
          if (ws.data.frames === 5 && !ws.data.language) return ws.close(1011, "gone");
          if (ws.data.frames === 3 + MORE_FRAMES && ws.data.language === "en") say({ type: "partial", segment_id: 0, text: MORE });
          return;
        }
        const said = fieldsOrNull(JSON.parse(m));
        if (said?.type === "start") {
          ws.data.language = String(said.language ?? "");
          return say({ type: "ready", sample_rate: 16000 });
        }
        if (said?.type !== "stop" || ws.data.language === "ja") return;
        setTimeout(() => {
          if (ws.data.language === "ko") return say({ type: "error", code: "transcription_failed", message: "the model stopped" });
          say({ type: "final", segment_id: 0, text: WHOLE });
          say({ type: "done" });
          ws.close(1000, "done");
        }, LATE_MS);
      },
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) };
}
