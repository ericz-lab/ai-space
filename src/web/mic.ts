/**
 * A microphone that was refused, said once for every one of them (docs/permissions.md#the-microphone): the panel's own
 * (voice.ts) and those of the apps it frames (shell/AppMic.tsx). `MicNotice.tsx` draws it, with the way to the switch.
 */
import { useSyncExternalStore } from "react";
import { IN_PHONE_APP } from "./front.ts";
import type { Key } from "./i18n.ts";

/** What a client says of the system's switch, on the document (docs/electron-desktop.md#the-microphone); its links are taken by the client. A phone's says `ok` or `denied`, and takes `open` only. */
export const MIC_ATTR = "data-client-mic";
export type ClientMic = "ok" | "denied" | "restart";
export const MIC_LINK = { open: "aispace://microphone", restart: "aispace://restart" } as const;

/** `client`, `phone`, `browser`: where the page runs (the desktop client, the iPhone's or Android's), and `system`: it said the system refused. `app`: refused to a framed app. `off`: the person's own word on an app. */
export type MicTrouble = { kind: "client" | "browser"; system: boolean; window?: boolean; app?: boolean } | { kind: "phone" } | { kind: "off"; app: string } | { kind: "failed" };
export type MicSay = { text: Key; act?: "open" | "restart" | "change" };

/** What a refusal comes to, null for a prompt the person only closed: they know. */
export function troubleOf(reason: string, at: { client: boolean; phone?: boolean; window: boolean; app?: boolean }): MicTrouble | null {
  if (/dismissed/i.test(reason)) return null;
  if (at.phone) return { kind: "phone" };
  const system = /system/i.test(reason);
  return at.client ? { kind: "client", system, ...(at.app ? { app: true } : {}) } : { kind: "browser", system, window: at.window };
}

/** `was`: the client said the switch was off since this trouble began. `mic` null: a client from before it said so. */
export function micSays(x: MicTrouble, mic: ClientMic | null, was: boolean): MicSay {
  if (x.kind === "off") return { text: "mic.off", act: "change" };
  if (x.kind === "failed") return { text: "mic.failed" };
  if (x.kind === "browser") return { text: x.system ? "mic.browserSystem" : x.window ? "mic.window" : "mic.browser" };
  // A phone's switch holds at once: nothing there waits for a restart. A client that says nothing is an older one, which takes no link.
  if (x.kind === "phone") return !mic ? { text: "mic.phone" } : mic === "ok" && was ? { text: "mic.on" } : { text: "mic.system", act: "open" };
  // Up to 0.6.0 the client kept it from the apps of a Space on its own computer, and tells neither case.
  if (!mic) return { text: x.app && !x.system ? "mic.update" : "mic.older" };
  if (mic === "ok" && was) return { text: "mic.on" };
  // Allowed, and refused all the same: this process began before the switch was turned.
  if (mic === "restart" || (mic === "ok" && x.system)) return { text: "mic.restart", act: "restart" };
  return { text: "mic.system", act: "open" };
}

let trouble: MicTrouble | null = null;
let drawn = 0;
const listeners = new Set<() => void>();
export function setMicTrouble(x: MicTrouble | null): void {
  trouble = x;
  for (const l of listeners) l();
}
const listen = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const useMicTrouble = () => useSyncExternalStore(listen, () => trouble, () => null);
/** The notice is on this page, so a refusal is said there. */
export function drawsMic(): () => void {
  drawn++;
  return () => void drawn--;
}

const inClient = () => /\bAISpaceDesktop\//.test(navigator.userAgent);
/** A refusal in the browser's words. False: this page has no notice, and says it itself. */
export function micRefused(reason: string, app = false): boolean {
  if (!drawn) return false;
  setMicTrouble(troubleOf(reason, { client: inClient(), phone: IN_PHONE_APP, window: matchMedia("(display-mode: standalone)").matches, app }));
  return true;
}
export const isRefusal = (e: unknown): e is DOMException => e instanceof DOMException && e.name === "NotAllowedError";

const clientMic = (): ClientMic | null => {
  const v = document.documentElement.getAttribute(MIC_ATTR);
  return v === "ok" || v === "denied" || v === "restart" ? v : null;
};
const watchClient = (changed: () => void) => {
  const seen = new MutationObserver(changed);
  seen.observe(document.documentElement, { attributes: true, attributeFilter: [MIC_ATTR] });
  return () => seen.disconnect();
};
export const useClientMic = () => useSyncExternalStore(watchClient, clientMic, () => null);
