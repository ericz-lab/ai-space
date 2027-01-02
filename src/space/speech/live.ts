import type { ServerWebSocket } from "bun";
import type { FailureKind } from "../model/failure.ts";
import { openSocket } from "../proxy-env.ts";
import type { WsAttachment, WsData } from "../terminal/service.ts";
import type { LiveSession, SpeechService } from "./service.ts";
import { languageHint, MAX_CONTEXT_CHARS, ProviderError, sourceOf, SpeechError, speechContext, TAG_PATTERN, PROVIDER_NAME_PATTERN, type LiveTarget, type SpeechAdapter, type SpeechCaller } from "./types.ts";
import { type Fields, fieldsOrNull } from "../decode.ts";

/**
 * One live dictation session (docs/speech.md#live-protocol) between the client's socket and a
 * provider's. The client's `start` is checked and the provider chosen from it; a provider whose socket
 * cannot be opened is a link failure and the next one is tried before anything reached the client;
 * once one answered, the session stays with it. Frames then pass through: binary PCM up (counted for the
 * ledger), JSON events down (`ready` gains `provider`). The session's ledger row is written when it ends.
 */

/** Frames held while the provider's socket opens: about a minute of 100 ms frames, as voice-studio holds. */
export const MAX_HELD_FRAMES = 640;
const START_DEADLINE_MS = 10_000;
/** Version 1 of the protocol fixes the audio format. */
const FORMAT = { format: "pcm_s16le", sample_rate: 16000, channels: 1 } as const;
const BYTES_PER_SECOND = FORMAT.sample_rate * 2 * FORMAT.channels;
/** The protocol's largest frame: 100 ms. */
const MAX_FRAME_BYTES = BYTES_PER_SECOND / 10;

export type Connect = (url: string, headers: Record<string, string>) => WebSocket;

const defaultConnect: Connect = (url, headers) => openSocket(url, { headers });

/** Close codes the Space itself sends, with the event before them. */
const CLOSE: Record<string, number> = { invalid_request: 4400, local_only: 4403, no_provider: 4404, unavailable: 4503 };

/** `streams`: only providers whose words come while the person speaks. `fixedTag`: the caller's tag stands and a `start` that names one is not asked (the assistant's dictation is always `voice-input`). `dictationSeconds`: how long the person's own dictation may be, told with `ready`. */
export function liveAttachment(opts: { service: Pick<SpeechService, "live" | "terms">; caller: SpeechCaller; fixedTag?: boolean; streams?: boolean; dictationSeconds?: () => number; corrections?: () => boolean; connect?: Connect; log?: (line: string) => void }): WsAttachment {
  const connect = opts.connect ?? defaultConnect;
  let client: ServerWebSocket<WsData> | undefined;
  let session: LiveSession | undefined;
  let start: { type: "start"; language: string; source: string; context?: string } & typeof FORMAT;
  let caller = opts.caller;
  let index = 0;
  let up: WebSocket | undefined;
  let upOpen = false;
  let adapter: SpeechAdapter | undefined;
  let machine = "";
  let held: (string | Uint8Array)[] = [];
  let audioBytes = 0;
  let language = "";
  const finals = new Map<number, number>();
  let providerError: { message: string; kind: FailureKind } | undefined;
  let done = false;
  let ended = false;
  let startTimer: ReturnType<typeof setTimeout> | undefined;

  const send = (event: Record<string, unknown>) => {
    if (client?.readyState === 1) client.send(JSON.stringify(event));
  };
  /** The Space's own refusal: an error event, then the close. */
  const refuse = (code: string, message: string) => {
    send({ type: "error", code, message });
    if (client?.readyState === 1) client.close(CLOSE[code] ?? 4503, message.slice(0, 120));
  };
  const finish = () => {
    if (ended || !session) return;
    ended = true;
    clearTimeout(startTimer);
    if (upOpen && adapter && session.whole(adapter)) return;
    const chars = [...finals.values()].reduce((a, b) => a + b, 0);
    session.finish(upOpen ? adapter : undefined, {
      ok: !providerError && upOpen,
      ...(providerError ? { error: providerError.message, kind: providerError.kind } : !upOpen ? { error: "the client left before a provider answered" } : {}),
      audioSeconds: audioBytes / BYTES_PER_SECOND,
      chars,
      ...(language ? { language } : {}),
      ...(machine ? { machine } : {}),
    });
  };

  /** The session cannot go on: the error event, the close and the row. */
  const fail = (message: string, kind: FailureKind) => {
    providerError = { message, kind };
    refuse("unavailable", message);
    finish();
  };

  /** Open the next candidate's socket; when none is left, refuse the session with the last reason. */
  const next = (reason?: string): void => {
    if (!session || !client || client.readyState !== 1) return finish();
    const candidate = session.candidates[index++];
    if (!candidate) return fail(reason ?? "no live provider could be reached", "transport");
    adapter = candidate;
    /** A socket that never opened: the next candidate when it was a link failure, else the end. */
    const notOpened = (message: string, kind?: FailureKind) => (session!.failed(candidate, message, kind) ? next(message) : fail(message, kind ?? "other"));
    const unreached = (e: unknown) => {
      if (ended || client?.readyState !== 1) return;
      const err = e instanceof ProviderError ? e : new ProviderError((e as Error).message);
      notOpened(err.message, err.kind);
    };
    let pending: LiveTarget | Promise<LiveTarget>;
    try {
      pending = session.target(candidate);
    } catch (e) {
      return unreached(e);
    }
    // A speech server first proves which of its addresses is the server; the client's frames are held meanwhile.
    if (pending instanceof Promise) return void pending.then((t) => open(candidate, t, notOpened), unreached);
    open(candidate, pending, notOpened);
  };

  /**
   * Open one target's socket. One that never opens is a link failure; when the target can be rerouted
   * (another address of the same server) that is tried once first, since nothing reached the client yet.
   */
  const open = (candidate: SpeechAdapter, target: LiveTarget, notOpened: (message: string, kind?: FailureKind) => void): void => {
    if (ended || !session || client?.readyState !== 1) return;
    machine = target.machine;
    let socket: WebSocket;
    try {
      socket = up = target.open ? target.open() : connect(target.url, target.headers);
    } catch (e) {
      return notOpened(`${candidate.name}: unreachable: ${(e as Error).message}`, "transport");
    }
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      if (up !== socket) return;
      upOpen = true;
      session!.opened(candidate, machine);
      socket.send(JSON.stringify(start));
      for (const frame of held) socket.send(frame);
      held = [];
    };
    socket.onmessage = (e) => {
      if (up !== socket || typeof e.data !== "string") return;
      let parsed: Fields | null;
      try {
        parsed = fieldsOrNull(JSON.parse(e.data));
      } catch {
        return;
      }
      if (!parsed) return;
      let event = parsed;
      if (typeof event.language === "string" && event.language) language = event.language;
      if (event.type === "ready") {
        const most = typeof event.max_seconds === "number" && event.max_seconds > 0 ? event.max_seconds : Infinity;
        event = { ...event, provider: candidate.name, ...(opts.dictationSeconds && caller.tag === "voice-input" ? { dictation_seconds: Math.min(opts.dictationSeconds(), most) } : {}), ...(opts.corrections && caller.tag === "voice-input" ? { corrections: opts.corrections() } : {}) };
      }
      else if (event.type === "final" && Number.isInteger(event.segment_id) && typeof event.text === "string") finals.set(event.segment_id as number, [...event.text].length);
      else if (event.type === "done") done = true;
      else if (event.type === "error") {
        const code = typeof event.code === "string" ? event.code : "error";
        const message = `${candidate.name}: ${code}: ${typeof event.message === "string" ? event.message : "live transcription failed"}`;
        // A busy GPU is a capacity limit, like a rate limit: the cell rests a minute. An API's refused key or rate limit (gemini.ts) reads as such.
        providerError = { message, kind: code === "busy" || code === "rate_limited" ? "rate" : code === "auth" ? "auth" : "other" };
      }
      send(event);
    };
    socket.onclose = (e) => {
      if (up !== socket) return;
      if (!upOpen) {
        // Never opened: the machine is off or the peer refused. Nothing reached the client, so the next one may answer.
        up = undefined;
        const message = `${candidate.name}: could not open its live socket (${e.code}${e.reason ? ` ${e.reason}` : ""})`;
        if (target.reroute) {
          return void target.reroute().then(
            (again) => (ended || client?.readyState !== 1 ? undefined : again ? open(candidate, again, notOpened) : notOpened(message, "transport")),
            () => (ended || client?.readyState !== 1 ? undefined : notOpened(message, "transport")),
          );
        }
        return notOpened(message, "transport");
      }
      if (!done && !providerError && client?.readyState === 1) providerError = { message: `${candidate.name}: the live socket closed before done (${e.code}${e.reason ? ` ${e.reason}` : ""})`, kind: e.code === 1006 ? "transport" : "other" };
      if (client?.readyState === 1) {
        const code = e.code === 1000 || (e.code >= 3000 && e.code <= 4999) ? e.code : 4002;
        client.close(code, (e.reason || (done ? "done" : "provider closed")).slice(0, 120));
      }
      finish();
    };
    socket.onerror = () => {
      /* onclose follows with the code */
    };
  };

  return {
    open(ws) {
      client = ws;
      startTimer = setTimeout(() => {
        if (!session) refuse("invalid_request", "send start within 10 s");
      }, START_DEADLINE_MS);
    },
    message(ws, m) {
      client = ws;
      if (!session) {
        if (typeof m !== "string") return refuse("invalid_request", "send start before audio");
        let msg: Fields | null;
        try {
          msg = fieldsOrNull(JSON.parse(m));
        } catch {
          return refuse("invalid_request", "start must be JSON");
        }
        if (!msg) return refuse("invalid_request", "start must be a JSON object");
        if (msg.type !== "start") return refuse("invalid_request", "the first message must be start");
        for (const [k, v] of Object.entries(FORMAT)) if (msg[k] !== undefined && msg[k] !== v) return refuse("invalid_request", `${k} must be ${v}`);
        const lang = msg.language ?? "";
        if (typeof lang !== "string" || !/^[A-Za-z-]{0,16}$/.test(lang)) return refuse("invalid_request", "language must be a language code");
        if (msg.tag !== undefined && !opts.fixedTag) {
          if (typeof msg.tag !== "string" || !TAG_PATTERN.test(msg.tag)) return refuse("invalid_request", "tag must be a short name");
          caller = { ...caller, tag: msg.tag };
        }
        if (msg.provider !== undefined && (typeof msg.provider !== "string" || !PROVIDER_NAME_PATTERN.test(msg.provider))) return refuse("invalid_request", "provider must be a provider name");
        if (msg.context !== undefined && (typeof msg.context !== "string" || msg.context.length > MAX_CONTEXT_CHARS)) return refuse("invalid_request", `context must be text of at most ${MAX_CONTEXT_CHARS} characters`);
        // Live is the person's own dictation: the Space's terms first (docs/speech.md#terms). With none and no
        // context of the client's, no context key at all.
        const context = speechContext(opts.service.terms, typeof msg.context === "string" ? msg.context : "");
        start = { type: "start", ...FORMAT, language: languageHint(lang), source: sourceOf(caller), ...(context ? { context } : {}) };
        try {
          session = opts.service.live(caller, { ...(typeof msg.provider === "string" ? { provider: msg.provider } : {}), ...(opts.streams ? { streams: true } : {}) });
        } catch (e) {
          if (e instanceof SpeechError) return refuse(e.code ?? "unavailable", e.message);
          return refuse("unavailable", (e as Error).message);
        }
        clearTimeout(startTimer);
        return next();
      }
      if (ended) return;
      if (typeof m === "string") {
        let type: unknown;
        try {
          type = fieldsOrNull(JSON.parse(m))?.type;
        } catch {
          return;
        }
        if (type !== "stop" && type !== "cancel") return;
        if (up && upOpen) up.send(JSON.stringify({ type }));
        else if (held.length < MAX_HELD_FRAMES) held.push(JSON.stringify({ type }));
        return;
      }
      const frame = new Uint8Array(m.buffer, m.byteOffset, m.byteLength);
      audioBytes += frame.byteLength;
      if (up && upOpen) up.send(frame);
      else if (held.length < MAX_HELD_FRAMES) held.push(frame.slice());
      else refuse("invalid_request", "too much audio before the provider was ready");
    },
    close() {
      held = [];
      const socket = up;
      up = undefined;
      if (socket) {
        try {
          socket.close(1000, "client left");
        } catch {
          /* already closed */
        }
      }
      finish();
    },
  };
}

/** What a session in this process says it starts with: the fields of the protocol's `start` it may set. */
export type LiveStart = { language?: string; context?: string; provider?: string };

/** One live session driven from this process (`openLive`). */
export type LiveClient = {
  /** 16 kHz s16le mono PCM, of any length: sent in frames of at most 100 ms. */
  send(pcm: Uint8Array): void;
  /** The audio ended: the remaining finals, then `done` and the close. */
  stop(): void;
  /** Abandon the session: the provider's socket is closed and the ledger row written now; no more events. */
  cancel(): void;
  /** The session ended: closed by either side. */
  readonly closed: boolean;
};

/**
 * A live session for a caller inside this process (Live Desk's cascade), through the same relay as a client's
 * socket: `liveAttachment` driven through an in-memory stand-in for that socket, so the provider is chosen,
 * failed over, held and recorded exactly as for `/api/speech/live`. `onEvent` gets each event of the protocol
 * (`ready` with `provider`, `partial`, `final`, `done`, `error`) as live.ts sends it; `onClose` the close
 * code and reason when the session ends on its own (not after `cancel`). Only providers that stream: a caller
 * in this process has the whole recording to transcribe itself. The tag stands as the caller's.
 */
export function openLive(opts: {
  service: Pick<SpeechService, "live" | "terms">;
  caller: SpeechCaller;
  start?: LiveStart;
  onEvent: (event: Fields) => void;
  onClose?: (code: number, reason: string) => void;
  connect?: Connect;
}): LiveClient {
  const attachment = liveAttachment({ service: opts.service, caller: opts.caller, fixedTag: true, streams: true, ...(opts.connect ? { connect: opts.connect } : {}) });
  let closed = false;
  // What live.ts uses of the client's socket: readyState, send, close.
  const client = {
    readyState: 1,
    send(text: string) {
      if (closed || typeof text !== "string") return;
      let event: Fields | null = null;
      try {
        event = fieldsOrNull(JSON.parse(text));
      } catch {
        /* live.ts sends JSON only */
      }
      if (event) opts.onEvent(event);
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      closed = true;
      client.readyState = 3;
      // As the server does when the socket closes: the attachment's close, which writes the row once.
      attachment.close(ws, code, reason);
      opts.onClose?.(code, reason);
    },
  };
  const ws = client as unknown as ServerWebSocket<WsData>;
  attachment.open(ws);
  const s = opts.start ?? {};
  attachment.message(ws, JSON.stringify({ type: "start", format: FORMAT.format, sample_rate: FORMAT.sample_rate, channels: FORMAT.channels, language: s.language ?? "", ...(s.context ? { context: s.context } : {}), ...(s.provider ? { provider: s.provider } : {}) }));
  return {
    send(pcm) {
      for (let at = 0; at < pcm.byteLength && !closed; at += MAX_FRAME_BYTES) {
        const piece = pcm.subarray(at, Math.min(pcm.byteLength, at + MAX_FRAME_BYTES));
        attachment.message(ws, Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength));
      }
    },
    stop() {
      if (!closed) attachment.message(ws, JSON.stringify({ type: "stop" }));
    },
    cancel() {
      if (closed) return;
      closed = true;
      client.readyState = 3;
      attachment.close(ws, 1000, "cancelled");
    },
    get closed() {
      return closed;
    },
  };
}
