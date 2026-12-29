/** Times a picture that did not come is asked for again; after them its words stand there. */
const TIMES = 3;
const WAIT_MS = 1500;

/** The address `src` is asked for with the `n`th time: another one, as a browser may answer the same from what it has of it. */
export function againAt(src: string, n: number): string {
  const u = new URL(src);
  u.searchParams.set("again", String(n));
  return u.href;
}

/** The pictures this Space serves inside `root` (an agent's, by its path) that a weak link broke are asked for again. */
export function picturesAgain(root: HTMLElement): () => void {
  const waits = new Set<ReturnType<typeof setTimeout>>();
  const broke = (e: Event) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.closest(".md-img") || !img.src.startsWith(`${location.origin}/api/`)) return;
    const n = Number(img.dataset.again ?? 0) + 1;
    if (n > TIMES) return;
    const wait = setTimeout(() => {
      waits.delete(wait);
      img.dataset.again = String(n);
      img.src = againAt(img.src, n);
    }, WAIT_MS * n);
    waits.add(wait);
  };
  // An image's error does not rise: heard on its way down.
  root.addEventListener("error", broke, true);
  return () => {
    root.removeEventListener("error", broke, true);
    waits.forEach(clearTimeout);
  };
}
