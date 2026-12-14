/**
 * The desk pet's rules in this client (docs/electron-desktop.md#the-desk-pet). In the window the
 * pet is the web panel's own (src/web/Pet.tsx, drawn by the panel inside its frame). On the
 * desktop it is core's (src/core/pet.ts: the same sheet, animations and mood table
 * as Pet.tsx, which core's pet.test.ts compares, plus the walk with a remembered place, a drag, a
 * size and a pause that Pet.tsx has no way to take), drawn with the panel's own markup and styles
 * (`.pet`, `.pet-say` in src/web/styles.css). What is added here: the saved settings, the window
 * along the bottom of the screen, what a click opens in the main window, and when it runs. No
 * Electron here.
 */
import { isPetSize, PET_SIZES, type PetOpen, type PetSize, BUBBLE_ROOM } from "../core/pet.ts";
import type { overlaySupport, Rect } from "./overlay.ts";
import type { Result } from "./ipc.ts";

export { PET_SIZES, type PetSize };

/** Where the pet is: the panel's own pet in the window, the pet on the desktop over every app, or none. */
export type PetPlace = "window" | "desktop" | "off";
export const PET_PLACES: readonly PetPlace[] = ["window", "desktop", "off"];

/** Settings › Desk Pet, kept under `features.deskPet`; `spot` is where it was left on the desktop, a fraction of the screen's width (core's `spotFraction`). */
export type PetSettings = { place: PetPlace; size: PetSize; spot?: number };

/** In the window and medium by default: the panel's pet, as before this feature. */
export function parsePetSettings(raw: unknown): PetSettings {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const place = PET_PLACES.includes(o.place as PetPlace) ? (o.place as PetPlace) : "window";
  const spot = typeof o.spot === "number" && Number.isFinite(o.spot) ? Math.min(Math.max(o.spot, 0), 1) : undefined;
  return { place, size: isPetSize(o.size) ? o.size : "medium", ...(spot !== undefined ? { spot } : {}) };
}

/** The pet's side in pixels (the sheet's cells are square). */
export const petPixels = (size: PetSize) => PET_SIZES[size];

/**
 * The desktop pet's window: the whole width of the work area's bottom, as high as the pet plus the
 * room its bubble needs, sitting on the work area's bottom edge (above the Dock or the taskbar).
 * The pet walks inside it; everything but the sprite lets clicks through.
 */
export function petWindow(area: Rect, size: PetSize): Rect {
  const height = petPixels(size) + BUBBLE_ROOM;
  return { x: area.x, y: area.y + area.height - height, width: area.width, height };
}

/**
 * What a click on the pet opens in the main window, as the panel's own pet does (its address's
 * fragment, src/web/panel-link.ts): the chat the mood points at, or the inbox. Undefined plays the
 * click animation instead.
 */
export function petClick(open: PetOpen | undefined): { hash: string } | undefined {
  if (!open) return undefined;
  return open.kind === "inbox" ? { hash: "inbox" } : { hash: `chat=${encodeURIComponent(open.agent)}` };
}

/** The desktop pet walks only while it is on the desktop, the system can show it, a Space is chosen, and the screen is neither locked nor asleep. */
export function petRuns(o: { place: PetPlace; usable: boolean; hasSpace: boolean; locked: boolean; asleep: boolean }): boolean {
  return o.place === "desktop" && o.usable && o.hasSpace && !o.locked && !o.asleep;
}

/** The desktop pet's window is open (paused or not). */
export const petShown = (o: { place: PetPlace; usable: boolean; hasSpace: boolean }) => o.place === "desktop" && o.usable && o.hasSpace;

/**
 * The panel's own pet is drawn only while the pet is "in the window": on the desktop there is one
 * pet, not two, and "off" means none. The panel's page takes this as `desktop-pet=off`
 * (src/renderer/panel/panel.html), which hides its pet without touching the panel's own setting.
 */
export const panelPetHidden = (place: PetPlace) => place !== "window";

/** A remembered spot moved by a drag, kept in 0…1; a tiny move is not worth a write. */
export const spotChanged = (before: number | undefined, after: number) => before === undefined || Math.abs(before - after) > 0.002;

/** What Settings › Desk Pet and the panel's frame read (`state.features.deskPet`). */
export type PetPrefsView = { support: ReturnType<typeof overlaySupport>; place: PetPlace; size: PetSize; panelPetHidden: boolean };

declare module "./ipc.ts" {
  interface Invokes {
    /** Settings › Desk Pet: where it is, and its size on the desktop. */
    "deskPet.set": (patch: { place?: PetPlace; size?: PetSize }) => Result<true>;
  }
}
