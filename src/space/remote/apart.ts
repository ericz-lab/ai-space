import { lookup } from "node:dns/promises";
import { CONNECT_LABEL, type RelayAddress } from "./protocol.ts";
import type { Apart } from "./trouble.ts";

const LOOKUP_MS = 5000;

/**
 * What keeps this Space from the relay, as far as one look on this machine tells: a name that is not found is a machine
 * without a network; one that is found, with no connection to it, is most often a network that closes the relay's port.
 * Nobody else is asked.
 */
export async function whyApart(relay: RelayAddress, find: (name: string) => Promise<unknown> = lookup): Promise<Apart> {
  let late: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([find(`${CONNECT_LABEL}.${relay.zone}`), new Promise((_, fail) => { late = setTimeout(() => fail(new Error("no answer")), LOOKUP_MS); })]);
    return "blocked";
  } catch { return "offline"; } finally { clearTimeout(late); }
}
