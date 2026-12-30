/**
 * The pairing under way, as the window shows it (src/main/features/pairing.ts, `features.pairing`):
 * the Space's host, where it stands, and the four digits to compare. Never the link, the code or the
 * claim.
 */
import type { PairingState } from "../core/pairing.ts";
import type { Result } from "./ipc.ts";

export type PairingView = {
  host: string;
  state: PairingState;
  /** The last try brought no answer, and it is tried again. */
  retrying: boolean;
};

declare module "./ipc.ts" {
  interface Invokes {
    /** Pairs with the Space of a link of its Settings › Connect a device; it is saved under `name`, or `id`'s address moves there. An error is `pair.<why the link is none>`. */
    "pairing.start": (link: string, as: { name?: string; id?: string }) => Result<true>;
    /** Goes on after nobody answered: the same code, asked for again. */
    "pairing.again": () => void;
    /** The person left: nothing more is asked, and nothing stays of it. */
    "pairing.stop": () => void;
  }
}
