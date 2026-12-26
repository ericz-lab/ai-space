import { useSyncExternalStore } from "react";
import { type Decoder, decodeValue, number, object, string } from "../../space/decode.ts";

/**
 * The desktop client's own update (docs/electron-desktop.md#updates): a newer version waits beside it,
 * which it says in an attribute of the document, as it does of its window (client-window.ts). The pill
 * (UpdatePill.tsx) answers with a link the client takes.
 */
export const UPDATE_ATTR = "data-client-update";
/** `asked` grows each time a press found something a restart would cut off, so the page asks first. */
export type ClientUpdate = { version: string; asked: number };
const clientUpdate: Decoder<ClientUpdate> = object({ version: string, asked: number });

export function readUpdate(raw: string | null): ClientUpdate | null {
  if (!raw) return null;
  try {
    return decodeValue(JSON.parse(raw), clientUpdate, UPDATE_ATTR);
  } catch {
    return null;
  }
}

const now = () => (typeof document === "undefined" ? null : document.documentElement.getAttribute(UPDATE_ATTR));
function watch(changed: () => void): () => void {
  const seen = new MutationObserver(changed);
  seen.observe(document.documentElement, { attributes: true, attributeFilter: [UPDATE_ATTR] });
  return () => seen.disconnect();
}
export const useClientUpdate = (): ClientUpdate | null => readUpdate(useSyncExternalStore(watch, now, () => null));

/** Asks the client to start again as the version that waits; `sure` once the person was asked. */
export const updateLink = (sure: boolean): string => `aispace://update${sure ? "?sure=1" : ""}`;
