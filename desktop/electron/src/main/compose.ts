/** Pictures of views put together: the window's own capture leaves out the views over it, and a view's those over it. */
import { nativeImage, type NativeImage } from "electron";
import type { Rect } from "../shared/app-view.ts";

/** The picture of what is under with the view's drawn over it where it sits (both BGRA bitmaps at the window's scale), as `capturePage` gives one: in pixels, so it can take another. */
export function composeShot(base: NativeImage, overlay: NativeImage, rect: Rect, scale: number): NativeImage {
  const bs = base.getSize(scale);
  const os = overlay.getSize(scale);
  const out = Buffer.from(base.toBitmap({ scaleFactor: scale }));
  const src = overlay.toBitmap({ scaleFactor: scale });
  if (out.length !== bs.width * bs.height * 4 || src.length !== os.width * os.height * 4) return base;
  const x0 = Math.round(rect.x * scale);
  const y0 = Math.round(rect.y * scale);
  const rows = Math.min(os.height, bs.height - y0);
  const cols = Math.min(os.width, bs.width - x0);
  for (let y = 0; y < rows; y++) src.copy(out, ((y0 + y) * bs.width + x0) * 4, y * os.width * 4, (y * os.width + cols) * 4);
  return nativeImage.createFromBitmap(out, { width: bs.width, height: bs.height });
}
