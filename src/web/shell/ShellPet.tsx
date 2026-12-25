/**
 * The desk pet in the shell (docs/unified-shell.md): only where it covers nothing. That is the empty
 * floor of a conversation's page beside its message box; every other page has something to read or
 * press down there, and a phone has no room. It says nothing: the rail's marks do.
 */
import { useEffect, useState } from "react";
import Pet, { PET_ROOM, type PetStrip } from "../Pet.tsx";
import { pageZoom } from "../zoom.ts";

type Box = { left: number; right: number; top: number; bottom: number };
const GAP = 8;

const inPage = (b: Box, z: number): Box => ({ left: b.left / z, right: b.right / z, top: b.top / z, bottom: b.bottom / z });

/** The rightmost stretch of the page's floor that nothing of `taken` reaches, wide enough for the pet; null when there is none. */
export function freeStrip(page: Box, taken: Box[], windowHeight: number): PetStrip | null {
  const low = taken.filter((b) => b.bottom > page.bottom - PET_ROOM.height && b.right > page.left && b.left < page.right).toSorted((a, b) => b.right - a.right);
  let right = page.right;
  for (const b of [...low, { left: page.left, right: page.left }]) {
    if (right - b.right >= PET_ROOM.width + 2 * GAP) return { left: Math.round(b.right + GAP), right: Math.round(right - GAP), bottom: Math.round(windowHeight - page.bottom) };
    right = Math.min(right, b.left);
  }
  return null;
}

/** `page`: what is shown, so it is measured anew when that changes. */
export default function ShellPet({ name, page }: { name: string; page: string }) {
  const [strip, setStrip] = useState<PetStrip | null>(null);
  // The strip is where the pet is drawn, so it is counted in the page's own pixels.
  const zoom = pageZoom();
  useEffect(() => {
    const main = document.querySelector(".sh-main");
    if (!main) return;
    const measure = () => {
      const next = freeStrip(inPage(main.getBoundingClientRect(), zoom), [...main.querySelectorAll(".tk-foot :is(.orders-composer, .develop-todobar, .develop-rw-strip, .tk-error, .tk-note), .tk-start-col")].map((e) => inPage(e.getBoundingClientRect(), zoom)), innerHeight / zoom);
      setStrip((s) => (s?.left === next?.left && s?.right === next?.right && s?.bottom === next?.bottom ? s : next));
    };
    const sizes = new ResizeObserver(measure);
    const watch = () => {
      sizes.disconnect();
      sizes.observe(main);
      for (const e of main.querySelectorAll(".tk-foot, .tk-start-col")) sizes.observe(e);
      // The box comes once the conversation is read.
      parts.disconnect();
      for (const e of [main, ...main.children]) parts.observe(e, { childList: true });
      measure();
    };
    const parts = new MutationObserver(watch);
    watch();
    return () => {
      sizes.disconnect();
      parts.disconnect();
    };
  }, [page, zoom]);
  return strip && <Pet name={name} strip={strip} quiet />;
}
