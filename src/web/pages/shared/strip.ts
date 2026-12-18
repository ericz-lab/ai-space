/**
 * Scroll a strip of tabs sideways until `tab` shows, and nothing else: `scrollIntoView` goes on into the
 * page that frames this one, so a thumbnail in the list of pages scrolled the list.
 */
export function showTab(strip: HTMLElement, tab: Element | null): void {
  if (!tab) return;
  const s = strip.getBoundingClientRect(), t = tab.getBoundingClientRect();
  if (t.left < s.left) strip.scrollLeft += t.left - s.left;
  else if (t.right > s.right) strip.scrollLeft += t.right - s.right;
}
