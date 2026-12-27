import type { ModelChoice } from "./api.ts";
import type { Key } from "./messages.ts";
import { gatewayModelName, gatewayModelOf } from "../space/runtimes/gateway-models.ts";

/**
 * How every model picker shows a choice (docs/model-machines.md#inventory): the server already
 * left out what is missing on its machine; one that is not signed in, or on a peer that is
 * offline, comes with `unavailable` and is shown greyed; a saved choice that is no longer offered
 * stays selected, marked, so nothing is rewritten behind the person's back.
 */

type T = (key: Key, vars?: Record<string, string | number>) => string;

/** The words for why a choice is greyed. */
export const reasonKey = (u: NonNullable<ModelChoice["unavailable"]> | "key-refused"): Key => (u === "offline" ? "models.offline" : u === "key-refused" ? "gateway.refused" : "models.signedOut");

export function ChoiceOption({ o, label, t }: { o: Pick<ModelChoice, "value" | "unavailable">; label: string; t: T }) {
  return (
    <option value={o.value} disabled={Boolean(o.unavailable)}>
      {o.unavailable ? `${label} (${t(reasonKey(o.unavailable))})` : label}
    </option>
  );
}

/**
 * A saved value outside the choices a picker lists: how it is named, and why it is not among them. A
 * model of the model gateway is offered beside the runtimes' (shell/ModelPill.tsx), so it is only said to be one.
 */
export function savedModel(value: string, t: T): { label: string; hint: string } {
  const gateway = gatewayModelOf(value);
  return gateway ? { label: gatewayModelName(gateway), hint: t("models.gateway") } : { label: value, hint: t("models.savedMissing") };
}

/** A saved value outside the offered choices: kept selected, marked as not available here. */
export function SavedChoice({ value, t }: { value: string; t: T }) {
  const { label, hint } = savedModel(value, t);
  return (
    <option value={value} disabled>
      {label} ({hint})
    </option>
  );
}
