/**
 * Which of two versions is later: the one rule the `space` command, the app catalog, the app studio
 * and AI Space Desktop compare versions by. It imports nothing, so the desktop client's main process
 * and the command line take it without the Server's configuration.
 *
 * `major.minor.patch` compared by number; a leading `v` is dropped, and anything after the three
 * numbers (`-dev.abc`, `+build`) is ignored, so `1.2.3-beta` and `1.2.3` are the same version here.
 * A missing or non-numeric part counts as 0.
 */
export function newerVersion(a: string, b: string): boolean {
  const n = (v: string) => v.replace(/^v/, "").split(/[.+-]/).slice(0, 3).map((x) => Number(x) || 0);
  const [x, y] = [n(a), n(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}
