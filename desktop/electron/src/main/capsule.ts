/**
 * Seam for phase 2: the floating capsule (type or speak a new thing, design boards capsule-*).
 *
 * Phase 1 has no capsule. The renderer's "点这里打字" link and the "试着说" rows already send
 * `capsule:open` (shared/ipc.ts); this is where phase 2 opens its own always-on-top,
 * transparent BrowserWindow (the one place in the design with a shadow), with its own preload
 * and bridge, and where the global hotkey (`globalShortcut` in `app.whenReady`, see index.ts)
 * calls in too. A thing the capsule creates goes to `POST /api/capture/text|image?to=space/order`
 * or `POST /api/orders` through the main process's `SpaceClient`, then the main window is told
 * with `orders:changed`.
 */
export type CapsuleRequest = { text?: string };

export function openCapsule(_req: CapsuleRequest): void {
  // Phase 2.
}
