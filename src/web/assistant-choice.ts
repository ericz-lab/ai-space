import type { AgentInfo } from "./api.ts";
import { groupKeyOf } from "./agent-groups.ts";
import { storedIn, stored as browserStored } from "./storage.ts";

/**
 * The chat's runtime/model pick as the Space keeps it (docs/assistant.md#choices-and-options): one per app agent,
 * holding the machine it was made on ("" = the Space the panel talks to) and the model ("" = the default).
 * Before the Space kept it, this browser did, per machine, under `chat-base-model:<agent id>`; that key is read
 * until the Space's pick has been read, moved there once, then removed.
 */

export type AssistantPick = { machine: string; model: string };

/** What `GET /api/assistant/options` and `PUT /api/assistant/choice` answer, as far as the chat reads it. */
export type AssistantOptionsAnswer = { choice: (AssistantPick & { updatedAt: number }) | null; /** The models picked, by machine ("" = the Space itself), that can answer now. */ picked?: Record<string, string> };

type Stored = ReturnType<typeof storedIn>;
type Variant = Pick<AgentInfo, "id" | "app" | "name" | "peer">;

const LEGACY = "chat-base-model:";

/**
 * The model the chat sends for `a`: the group's pick when it was made on `a`'s machine, else the default;
 * `picks` has no entry until the Space answered, and then this browser's earlier pick stands in.
 */
export function pickFor(picks: Record<string, AssistantPick | null>, a: Variant, kv: Stored = browserStored): string {
  const pick = picks[groupKeyOf(a)];
  if (pick === undefined) return kv.get(LEGACY + a.id) ?? "";
  return pick && pick.machine === (a.peer ?? "") ? pick.model : "";
}

/** The pick this browser kept for the group: the shown machine's first, else another machine's; none when every one is the default. */
export function legacyPick(variants: Variant[], shown: Variant, kv: Stored = browserStored): AssistantPick | undefined {
  for (const v of [shown, ...variants.filter((x) => x.id !== shown.id)]) {
    const model = kv.get(LEGACY + v.id);
    if (model) return { machine: v.peer ?? "", model };
  }
  return undefined;
}

/** Remove the group's browser-kept picks: the Space's is the one used now. */
export function forgetLegacy(variants: Variant[], kv: Stored = browserStored): void {
  for (const v of variants) kv.remove(LEGACY + v.id);
}
