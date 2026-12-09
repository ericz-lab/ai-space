/**
 * For `Surface.insets`: how much of the stage's top a kind's control takes where the comment
 * layer docks its pins (the top-right corner). 0 when the control is elsewhere or hidden.
 */
export function topRightInset(host: HTMLElement, control: Element | null | undefined): number {
  if (!control) return 0;
  const h = host.getBoundingClientRect();
  const r = control.getBoundingClientRect();
  if (!r.width || !r.height) return 0;
  const inCorner = r.right > h.right - 72 && r.top < h.top + 48;
  return inCorner ? Math.max(0, Math.round(r.bottom - h.top)) : 0;
}
