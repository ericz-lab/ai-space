/**
 * An app's tab in front frozen into a picture under a card of the window's page (the downloads
 * list): an app's tab is a view over the page, so while such a card is open the tab's view is taken
 * off and its picture shown in its place (src/main/views.ts `freeze`, drawn by ViewHost.tsx), and
 * the card is over it too.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { space } from "./bridge.ts";

let frozen: string | null = null;
const frozenListeners = new Set<() => void>();
const setFrozen = (v: string | null) => {
  frozen = v;
  for (const l of frozenListeners) l();
};
/** The picture of the app's tab in front while a card holds it frozen (ViewHost draws it). */
export const useFrozenView = () =>
  useSyncExternalStore(
    (l) => {
      frozenListeners.add(l);
      return () => frozenListeners.delete(l);
    },
    () => frozen,
  );

/**
 * While `active`, the app's tab in front is a picture (src/main/views.ts `freeze`), so a card of the
 * window's page (the downloads list) draws over it; put back after. The view leaves only once the
 * picture is drawn here ("view.frozen"), and the picture goes only once the view is back
 * ("view.thaw" resolves), so neither swap shows a frame without both. Several cards may hold it at
 * once: the view comes back when the last lets go. True once no view is over the window's page.
 */
let holders = 0;
const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
export function useFrozenTab(active: boolean): boolean {
  const [clear, setClear] = useState(false);
  useEffect(() => {
    if (!active) return;
    let here = true;
    const cleared = () => here && setClear(true);
    holders++;
    if (holders === 1)
      void space.invoke("view.freeze").then(async (url) => {
        if (!url) return cleared();
        if (holders === 0) return;
        // Decoded before it is put in, so its first frame is the whole picture.
        await new Promise<void>((r) => {
          const img = new Image();
          img.onload = img.onerror = () => r();
          img.src = url;
          void img.decode?.().then(r, r);
        });
        if (holders === 0) return;
        setFrozen(url);
        await nextFrame();
        if (holders > 0) void space.invoke("view.frozen").then(cleared);
      });
    else cleared();
    return () => {
      here = false;
      setClear(false);
      holders--;
      if (holders > 0) return;
      void space.invoke("view.thaw").then(() => {
        if (holders === 0) requestAnimationFrame(() => setFrozen(null));
      });
    };
  }, [active]);
  return clear;
}
