import { type Decoded, object, oneOf, optional, string } from "../decode.ts";
import { isGatewayRuntime } from "../runtimes/gateway-models.ts";
import type { RuntimeRegistry } from "../runtimes/registry.ts";
import type { RuntimeKind } from "../runtimes/types.ts";

/**
 * On whose account a turn runs, worked out when it begins and kept with its run (runs.ts): what fails is told
 * by it later (src/web/shell/failure-words.ts), whatever the default, the settings or the next message's model
 * are by then. By what the runtime is, never by its name.
 */

/** `account`: the CLI's own sign-in; `gateway`: a key of the built-in model gateway. `name`: whose, where it is known. */
export const RUN_SOURCE = object({ by: oneOf(["account", "gateway"]), name: optional(string) });
export type RunSource = Decoded<typeof RUN_SOURCE>;

/** Whose account each agent CLI signs in to. */
export const ACCOUNTS: Partial<Record<RuntimeKind, string>> = { "claude-code": "Claude", "codex-cli": "ChatGPT", "deepseek-harness": "DeepSeek", "agy-cli": "Antigravity" };

/**
 * Undefined where it is not certain: a runtime through another gateway, or a CLI that no probe saw signed in or
 * out, which may answer with an address or a key of its own (runtimes/own-access.ts).
 */
export function runSource(deps: { runtimes: Pick<RuntimeRegistry, "spec" | "gatewayVendor">; signedIn: (runtime: string) => boolean | undefined }, runtime: string, model: string | null): RunSource | undefined {
  const spec = deps.runtimes.spec(runtime);
  if (isGatewayRuntime(runtime) || (spec && "gateway" in spec && spec.gateway === "space")) {
    const name = model ? deps.runtimes.gatewayVendor(model) : undefined;
    return { by: "gateway", ...(name ? { name } : {}) };
  }
  if (!spec || (spec.kind === "claude-code" && (spec.gatewayUrl || spec.gatewayProblem)) || deps.signedIn(runtime) === undefined) return undefined;
  const name = ACCOUNTS[spec.kind];
  return name ? { by: "account", name } : undefined;
}
