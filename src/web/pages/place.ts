/** What `placeChildren` needs of a list element and its children. */
type Child = { remove(): void };
type List<T> = { readonly children: ArrayLike<T>; insertBefore(node: T, at: T | null): unknown; moveBefore?(node: T, at: T | null): unknown };

/**
 * Make `want` the list's children, touching only what differs. A frame taken out of the document, even to
 * go back where it was, loads its page again, so what is in its place already stays there, and what
 * changes places is moved with `moveBefore` where the browser has it (it keeps the frame's page).
 */
export function placeChildren<T extends Child>(list: List<T>, want: T[]): void {
  const keep = new Set(want);
  for (const c of Array.from(list.children)) if (!keep.has(c)) c.remove();
  const inList = new Set(Array.from(list.children));
  want.forEach((node, i) => {
    const at = list.children[i] ?? null;
    if (at === node) return;
    if (inList.has(node) && list.moveBefore) list.moveBefore(node, at);
    else list.insertBefore(node, at);
  });
}
