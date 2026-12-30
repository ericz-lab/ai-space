import { letterOf } from "../space/letter-key.ts";

/** What the person's layout prints on each key: Chrome and Edge say it, on https and localhost. */
let printed: ReadonlyMap<string, string> | undefined;
type Keyboard = { getLayoutMap?: () => Promise<ReadonlyMap<string, string>> };
const read = () => void (navigator as Navigator & { keyboard?: Keyboard }).keyboard?.getLayoutMap?.().then((map) => void (printed = map), () => {});
if (typeof window !== "undefined" && typeof navigator !== "undefined") {
  read();
  // Another layout may have been chosen meanwhile; no browser tells.
  window.addEventListener("focus", read);
}

/** The letter of a key press on this person's keyboard, for a shortcut. */
export const letterKey = (e: { key: string; code: string; altKey: boolean }): string => letterOf(e, printed);
