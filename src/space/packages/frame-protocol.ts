/**
 * What an application frame's pages tell the shell around them (docs/app-packages.md#in-a-frame). Shared by the
 * gateway, whose own pages send it, and the shell. The shell takes a message only from its own frame's window, and
 * trusts nothing in it: an app that forges one makes the shell open that same app again, or draw its Open button.
 */
import { type Decoder, lenient, object, oneOf, optional, string } from "../decode.ts";

/**
 * On an app's origin, the gateway's own: 204 while the frame's session is live, 401 without one. As the path of a
 * framed entry (`/_space/apps/<app>?frame=1&path=/_space/package-frame`) it renews the session and opens no page.
 */
export const FRAME_PATH = "/_space/package-frame";
const TAG = "space-app-frame" as const;

/**
 * `ready`: the session's cookie was kept, the app's page comes next. `blocked`: the browser did not keep it. `ended`: a
 * page was asked for without a live session (`path`), so the frame needs a new ticket.
 */
export type FrameState = "ready" | "blocked" | "ended";
export type FrameMessage = { tag: typeof TAG; state: FrameState; path?: string };

const message: Decoder<FrameMessage> = object({ tag: oneOf([TAG]), state: oneOf(["ready", "blocked", "ended"]), path: optional(string) });

export const frameMessage = (state: FrameState): FrameMessage => ({ tag: TAG, state });
/** A message in this shape, or null for anything else a frame may post. */
export const readFrameState = (raw: unknown): FrameMessage | null => lenient(message)(raw, "message") ?? null;
