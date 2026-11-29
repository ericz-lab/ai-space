/**
 * The product's name and identity in one place: the title bar, the window title, the menus and
 * the packaged app (package.ts) all read it, so a rename is a change of this file only.
 */
export const BRAND = {
  /** What the person sees: title bar, window title, app menu, installer, Dock / taskbar. */
  name: "AI Space",
  /** The packaged app's id (macOS bundle id, Windows AppUserModelID). Distinct from the retired native Mac client's `dev.ai-space.desktop`, which may still be installed beside it. */
  appId: "dev.ai-space.client",
  /** The executable and artifact base name on Windows and Linux. */
  executable: "ai-space",
} as const;
