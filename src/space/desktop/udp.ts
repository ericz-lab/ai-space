/**
 * The UDP path of a desktop session (docs/desktop.md#the-udp-path): a WebRTC data channel the viewer
 * opens to this host, direct between the two where the network allows, carrying the session's frames in
 * chunks (protocol.ts `chunkFrame`) and the viewer's acknowledgements back. The session's WebSocket stays
 * the signalling, the input and the fallback; nothing here knows about video.
 *
 * WebRTC is werift's (pure TypeScript, so it runs wherever Bun does; loaded only when a viewer asks for
 * this path). The viewer makes the offer and the data channel (ordered, with a packet lifetime, so a
 * chunk the path lost is given up instead of holding every one behind it); this side answers with its
 * candidates gathered, no trickling. STUN servers come from the host's configuration, never the viewer.
 */
import type { RTCDataChannel, RTCPeerConnection } from "werift";

export type UdpLink = {
  /** The answer's SDP, with this host's candidates. */
  answer: string;
  send(chunk: Uint8Array): boolean;
  /** Bytes the data channel has queued and not yet put on the wire. */
  buffered(): number;
  /** The pair of addresses in use, once connected ("udp 192.168.1.5:61234 → 192.168.1.9:53120"). */
  route(): string | undefined;
  close(): void;
};

export type UdpEvents = {
  /** The data channel is open: frames may go on it. */
  onOpen: () => void;
  /** The path ended or never came up (the reason, for the log and the viewer). */
  onClosed: (why: string) => void;
  /** A text message from the viewer on the channel (acknowledgements). */
  onText: (text: string) => void;
  /** A text message on the viewer's second channel, `input`: the pointer and the keys. */
  onInput: (text: string) => void;
};

/** How long the viewer's channel has to open before the path is given up. */
export const UDP_OPEN_MS = 10_000;
/** A gathering of this host's candidates that takes longer is cut short (a STUN server that does not answer). */
const GATHER_MS = 3000;
/** The label of the viewer's reliable channel for input; every other label is the frames' channel. */
export const INPUT_CHANNEL = "input";
/** The largest offer taken from a viewer. */
export const MAX_SDP = 20_000;

export async function answerUdp(offerSdp: string, stun: string[], ev: UdpEvents): Promise<UdpLink> {
  const { RTCPeerConnection } = await import("werift");
  // No configured server means none: werift's own default (stun.l.google.com) is never asked.
  const pc: RTCPeerConnection = new RTCPeerConnection({ iceServers: stun.map((urls) => ({ urls })), iceUseDefaultStunServer: false });
  let channel: RTCDataChannel | undefined;
  let done = false;
  const closed = (why: string) => {
    if (done) return;
    done = true;
    clearTimeout(openTimer);
    try {
      void pc.close();
    } catch {
      /* closed */
    }
    ev.onClosed(why);
  };
  const openTimer = setTimeout(() => closed("the data channel did not open"), UDP_OPEN_MS);
  pc.connectionStateChange.subscribe((st) => {
    if (st === "failed" || st === "closed") closed(`the connection ${st}`);
  });
  pc.iceConnectionStateChange.subscribe((st) => {
    if (st === "disconnected" || st === "failed") closed(`the path ${st}`);
  });
  pc.onDataChannel.subscribe((ch) => {
    if (ch.label === INPUT_CHANNEL) {
      ch.onMessage.subscribe((m) => {
        if (!done && typeof m === "string") ev.onInput(m);
      });
      return;
    }
    if (channel) return;
    channel = ch;
    const opened = () => {
      if (done) return;
      clearTimeout(openTimer);
      ev.onOpen();
    };
    if (ch.readyState === "open") opened();
    ch.stateChanged.subscribe((st) => {
      if (st === "open") opened();
      else if (st === "closed" || st === "closing") closed("the data channel closed");
    });
    ch.onMessage.subscribe((m) => {
      if (typeof m === "string") ev.onText(m);
    });
  });
  try {
    await pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
    await pc.setLocalDescription(await pc.createAnswer());
    if (pc.iceGatheringState !== "complete") {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, GATHER_MS);
        pc.iceGatheringStateChange.subscribe((st) => {
          if (st === "complete") {
            clearTimeout(t);
            resolve();
          }
        });
      });
    }
  } catch (e) {
    closed(`the offer was refused: ${String((e as Error).message ?? e).slice(0, 120)}`);
    throw e;
  }
  const answer = pc.localDescription?.sdp ?? "";
  return {
    answer,
    send(chunk) {
      if (done || !channel || channel.readyState !== "open") return false;
      try {
        channel.send(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        return true;
      } catch {
        return false;
      }
    },
    buffered: () => channel?.bufferedAmount ?? 0,
    route() {
      const pair = pc.iceTransports[0]?.connection.nominated;
      return pair ? `udp ${pair.localCandidate.host}:${pair.localCandidate.port} → ${pair.remoteCandidate.host}:${pair.remoteCandidate.port}` : undefined;
    },
    close: () => closed("closed"),
  };
}
