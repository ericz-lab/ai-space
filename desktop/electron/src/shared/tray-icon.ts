/**
 * The tray icon while an agent works anywhere (the Mac's menu bar shows a filled mark then): the
 * same picture with a dot in its lower right corner, cut free of the mark by a clear ring. Drawn
 * on the icon's own pixels (`nativeImage.toBitmap()`, 4 bytes a pixel), so no second set of assets.
 * Pure.
 */
export type Pixel = [number, number, number, number];

/** A copy of `bitmap` (width × height, 4 bytes a pixel, in the bitmap's own channel order) with the dot. */
export function withDot(bitmap: Uint8Array, width: number, height: number, color: Pixel): Uint8Array {
  const out = new Uint8Array(bitmap);
  const r = Math.max(2, width * 0.2);
  const ring = r + Math.max(1, width * 0.08);
  const cx = width - r - 0.5;
  const cy = height - r - 0.5;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = Math.hypot(x + 0.5 - cx - 0.5, y + 0.5 - cy - 0.5);
      if (d > ring) continue;
      const i = (y * width + x) * 4;
      if (d <= r) out.set(color, i);
      else out.set([0, 0, 0, 0], i);
    }
  }
  return out;
}

/** A round dot filling a `size` square (4 bytes a pixel), as the Windows taskbar's overlay badge. */
export function dotBitmap(size: number, color: Pixel): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const r = size / 2;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (Math.hypot(x + 0.5 - r, y + 0.5 - r) <= r - 0.5) out.set(color, (y * size + x) * 4);
  return out;
}
