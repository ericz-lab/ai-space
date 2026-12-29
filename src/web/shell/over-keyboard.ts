import { type RefObject, useEffect, useState } from "react";

/** Less than any phone's keyboard takes of its screen, and more than a browser's own bars do. */
const KEYBOARD = 240;
/** A finger on something else takes the focus first and presses after: what it is on must still be there. */
const LEAVE_MS = 300;

/** Whether the view is as low as one that made room for a phone's keyboard (the iPhone client's does, ShellView.swift; Safari lays its keyboard over the page). */
export const besideKeyboard = (view: number, screen: number): boolean => screen - view > KEYBOARD;

/** Whether the person writes in `page`'s box with a phone's keyboard under it: until the keyboard is gone, not only the focus. */
export function useOverKeyboard(page: RefObject<HTMLElement | null>): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    if (!matchMedia("(pointer: coarse)").matches) return;
    let leave: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      clearTimeout(leave);
      const at = document.activeElement;
      if (!besideKeyboard(innerHeight, screen.height)) setOver(false);
      else if (at instanceof HTMLTextAreaElement && page.current?.contains(at)) setOver(true);
      else leave = setTimeout(() => setOver(false), LEAVE_MS);
    };
    look();
    const heard = [[document, "focusin"], [document, "focusout"], [window, "resize"]] as const;
    for (const [on, name] of heard) on.addEventListener(name, look);
    return () => {
      clearTimeout(leave);
      for (const [on, name] of heard) on.removeEventListener(name, look);
    };
  }, []);
  return over;
}
