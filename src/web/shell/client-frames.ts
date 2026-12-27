/**
 * The desktop client signs in the frames of apps on another site, as their own tabs are, which no browser does
 * (docs/electron-desktop.md#apps-of-other-machines). It says for which origins in an attribute of the document, as it does of
 * its window (client-window.ts), and which of them wait for a sign-in in their own tab.
 */
import { useMemo, useSyncExternalStore } from "react";
import { type Decoder, array, decodeValue, object, string } from "../../space/decode.ts";
import { attributeStore } from "./client-window.ts";
import { canFrame } from "./shell-rules.ts";

export const FRAMES_ATTR = "data-client-frames";
export type ClientFrames = { open: string[]; signIn: string[] };
const NONE: ClientFrames = { open: [], signIn: [] };
const clientFrames: Decoder<ClientFrames> = object({ open: array(string), signIn: array(string) });

export function readFrames(raw: string | null): ClientFrames {
  if (!raw) return NONE;
  try {
    return decodeValue(JSON.parse(raw), clientFrames, FRAMES_ATTR);
  } catch {
    return NONE; // another version of the client: these apps open in tabs
  }
}

const given = attributeStore(FRAMES_ATTR);

/** How an app shows here: in a frame, in a tab of its own, or in a frame once the person signed in to it in its tab. */
export type Framing = "frame" | "tab" | "signIn";
export function framingOf(app: { manifestOnly: boolean } | undefined, href: string | undefined, page: { origin: string }, client: ClientFrames): Framing {
  if (!app || !href || !canFrame(app, href, page, client.open)) return "tab";
  return client.signIn.includes(new URL(href, page.origin).origin) ? "signIn" : "frame";
}
export function useFraming(): (app: { manifestOnly: boolean } | undefined, href: string | undefined) => Framing {
  const raw = useSyncExternalStore(given.watch, given.now, () => null);
  return useMemo(() => {
    const client = readFrames(raw);
    return (app, href) => framingOf(app, href, location, client);
  }, [raw]);
}
