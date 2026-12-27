/**
 * The model gateway's own models in a conversation (docs/model-gateway.md#in-a-conversation): a text
 * model of a provider that is on, run in Claude Code through the gateway. Nothing is written for it: the
 * registry derives one runtime from what gateway.yaml has now, and a pick is `model_gateway/<provider>/<model>`.
 * The name holds an underscore, which neither a runtime of runtimes.yaml nor a provider may have, so
 * it never means one of those. Plain data and words, shared with the panel.
 */
export const GATEWAY_RUNTIME = "model_gateway";

/** What a conversation may pick from the gateway: each model with the vendor to show, or why there is none to pick. */
export type GatewayChoices = {
  /** `unavailable`: its vendor refused the key, so it is shown and cannot be picked. */
  models: { value: string; model: string; vendor: string; unavailable?: "key-refused" }[];
  /** The gateway has models, but Claude Code, which runs them, is not on this machine. */
  problem?: "no-claude";
};

const PREFIX = `${GATEWAY_RUNTIME}/`;
/** `provider/model`, each part as gateway.yaml takes it (gateway/types.ts). */
const ID_RE = /^[a-z][a-z0-9-]{0,31}\/[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

/** The pick for a gateway model. */
export const gatewayPick = (id: string): string => PREFIX + id;

/** The gateway's `provider/model` a pick names; undefined for a pick of another kind. */
export function gatewayModelOf(value: string | null | undefined): string | undefined {
  const id = value?.startsWith(PREFIX) ? value.slice(PREFIX.length) : "";
  return ID_RE.test(id) ? id : undefined;
}

/** `provider/model` as it is named to the person: the vendor's own name for it. */
export const gatewayModelName = (id: string): string => id.slice(id.indexOf("/") + 1);

/** Why a turn does not start: the model was removed or turned off, and nothing else answers in its place. */
export const gatewayModelGone = (id: string): string => `${id} is no longer in the model gateway; pick another model`;
/** The `provider/model` such a refusal is about, for the panel to say it in the person's language. */
export const goneGatewayModel = (error: string): string | undefined => /(\S+) is no longer in the model gateway;/.exec(error)?.[1];
