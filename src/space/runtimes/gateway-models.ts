/**
 * The model gateway's own models in a conversation (docs/model-gateway.md#in-a-conversation): a text
 * model of a provider that is on, run by one of two harnesses through the gateway, ai-space's own or Claude
 * Code. Nothing is written for it: the registry derives one runtime for each from what gateway.yaml has now,
 * and a pick is `<runtime>/<provider>/<model>`. Their names hold an underscore, which neither a runtime of
 * runtimes.yaml nor a provider may have, so they never mean one of those. Plain data and words, shared with the panel.
 */
export type HarnessKind = "space-harness" | "claude-code";

/** The gateway's own models in Claude Code. */
export const GATEWAY_RUNTIME = "model_gateway";
/** The same models in ai-space's own harness (docs/harness.md), which is there with every Space. */
export const HARNESS_RUNTIME = "space_harness";
export const GATEWAY_RUNTIMES: Record<HarnessKind, string> = { "space-harness": HARNESS_RUNTIME, "claude-code": GATEWAY_RUNTIME };

/** Whether a runtime is one of those two. */
export const isGatewayRuntime = (name: string | null | undefined): boolean => name === GATEWAY_RUNTIME || name === HARNESS_RUNTIME;

/** What a conversation may pick from the gateway: each model with the vendor to show, or why there is none to pick. */
export type GatewayChoices = {
  /**
   * `value` is the pick on the harness that runs them when nobody chose one. `only`: the one harness that speaks its
   * vendor's API. `unavailable`: its vendor refused the key, so it is shown and cannot be picked.
   */
  models: { value: string; model: string; vendor: string; only?: HarnessKind; unavailable?: "key-refused" }[];
  /** Every runtime here whose models are the gateway's, with the harness it is: those two, and the ones runtimes.yaml has. Absent from an older peer's, which has Claude Code only. */
  runs?: Record<string, HarnessKind>;
  /** The harness that is not on this machine and can be installed. */
  missing?: "claude-code";
  /** An older peer's word for it: the gateway has models, and nothing there runs them. */
  problem?: "no-claude";
};

/** `provider/model`, each part as gateway.yaml takes it (gateway/types.ts). */
const ID_RE = /^[a-z][a-z0-9-]{0,31}\/[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

/** The pick for a gateway model. */
export const gatewayPick = (id: string, runtime: string = GATEWAY_RUNTIME): string => `${runtime}/${id}`;

/** The harness that runs a model of the gateway where `kind` was asked for: that one, unless another is the only one that can. */
export const harnessFor = (id: string, kind: HarnessKind, gateway: GatewayChoices | undefined): HarnessKind => gateway?.models.find((m) => m.model === id)?.only ?? kind;

/** The gateway's `provider/model` a pick names; undefined for a pick of another kind. */
export function gatewayModelOf(value: string | null | undefined): string | undefined {
  const slash = value?.indexOf("/") ?? -1;
  const id = isGatewayRuntime(value?.slice(0, slash)) ? value!.slice(slash + 1) : "";
  return ID_RE.test(id) ? id : undefined;
}

/** `provider/model` as it is named to the person: the vendor's own name for it. */
export const gatewayModelName = (id: string): string => id.slice(id.indexOf("/") + 1);

/** Why a turn does not start: the model was removed or turned off, and nothing else answers in its place. */
export const gatewayModelGone = (id: string): string => `${id} is no longer in the model gateway; pick another model`;
/** Why a turn does not start in Claude Code: the model is not asked in Anthropic Messages (`textApiOf`). */
export const gatewayModelElsewhere = (id: string): string => `${id} is asked in OpenAI's API, which Claude Code does not speak; start a new conversation with it in ai-space's own harness`;
/** The `provider/model` such a refusal is about, for the panel to say it in the person's language. */
export const goneGatewayModel = (error: string): string | undefined => /(\S+) is no longer in the model gateway;/.exec(error)?.[1];
