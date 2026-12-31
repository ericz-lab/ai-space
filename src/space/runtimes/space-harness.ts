import { resolve } from "node:path";
import type { GatewayLink } from "../gateway/types.ts";
import { ENTRY } from "../paths.ts";
import { agentArgs, agentOutcome, chatArgs, chatStream, gatewayFingerprint, tracedCost, turnCosts } from "./claude-code.ts";
import { ClaudeLive } from "./claude-live.ts";
import { filledTiers, gatewayClaudeEnv, overGatewayTiers } from "./gateway-env.ts";
import { gatewayModelGone } from "./gateway-models.ts";
import { harnessHome, readHarnessTranscript } from "./harness-transcript.ts";
import { LivePool } from "./live.ts";
import { spawnCollect } from "./process.ts";
import { type ChatTurn, type RuntimeAdapter, type SpaceHarnessSpec, type TierModels, Unsupported } from "./types.ts";

/**
 * ai-space's own agent harness as a runtime (docs/harness.md, docs/runtimes.md#the-space-harness):
 * `space harness` speaks Claude Code's protocol with Claude Code's flags, so its live process is a
 * `ClaudeLive` and its one-shot turns and agent runs are Claude Code's. What differs is here: the command
 * is this installation's own, the model always comes through the built-in model gateway, each process with
 * a token of its own, and the sessions are the harness's.
 *
 * No `complete`: an app's plain answer needs no agent, it names a gateway model (docs/model.md#models).
 */

/**
 * This installation's `space harness`, from a checkout or a release archive (its Bun is the one that runs
 * now). It runs in the conversation's directory: Bun would take that project's `.env` and `bunfig.toml`
 * for its own, so both are turned off.
 */
export const spaceHarnessCommand = (): string[] => [process.execPath, "--no-env-file", `--config=${resolve(import.meta.dir, "space-harness.bunfig.toml")}`, ENTRY, "harness"];

type Env = Record<string, string | undefined>;
/** A process that may start: the model it gets, its environment, and the run its answers are traced under. */
type Route = { model: string; run: string; env: (base: Env | undefined) => Env };

export function createSpaceHarness(spec: SpaceHarnessSpec & { models?: TierModels }, deps: { gateway?: GatewayLink } = {}): RuntimeAdapter {
  const cli = spec.bin ?? spaceHarnessCommand();
  const live = new LivePool({ fingerprint: gatewayFingerprint });
  const home = () => spec.home ?? harnessHome();

  /** Read per process, so a provider or a tier saved in Settings applies to the next one. */
  const route = (named?: string): Route | { error: string } => {
    const link = deps.gateway;
    const url = link?.base();
    if (!link || !url) return { error: `runtime ${spec.name} answers through the built-in model gateway, which is off: ${link?.problem() ?? "this space has none"}` };
    const tiers = filledTiers(overGatewayTiers(spec.models, link.tiers()));
    const model = named || tiers.intermediate;
    if (!model) return { error: `runtime ${spec.name} has no model: choose the model gateway's tiers in Settings, or pin one under models: in runtimes.yaml` };
    if (!link.kindsOf(model)?.includes("text")) return { error: gatewayModelGone(model) };
    const { run, token } = link.issue();
    return { model, run, env: (base) => ({ ...gatewayClaudeEnv(url, token, tiers, base ?? process.env), SPACE_HARNESS_HOME: home() }) };
  };
  const routed = (turn: ChatTurn, r: Route): ChatTurn => ({ ...turn, model: r.model, env: r.env(turn.env) });
  const openLive = (turn: ChatTurn, r: Route) => new ClaudeLive(cli, turn, [], undefined, gatewayFingerprint, turnCosts(deps.gateway!, r.run), true);

  return {
    name: spec.name,
    kind: "space-harness",
    backend: "local",
    capabilities: { complete: false, agent: true, chat: true },

    complete: () => Promise.reject(new Unsupported(spec.name, "completions")),

    async runAgent(run) {
      const r = route(run.model);
      if ("error" in r) return { ok: false, error: r.error, output: "", timedOut: false, backend: "local" };
      const res = await spawnCollect([...cli, ...agentArgs({ ...run, model: r.model })], { cwd: run.cwd, env: r.env(run.env), stdin: run.prompt, signal: run.signal });
      // A run that failed or was stopped has been paid for as well.
      const cost = tracedCost(deps.gateway!, r.run);
      return { ...agentOutcome(res, () => cost), ...cost };
    },

    chat(original, cb) {
      const r = route(original.model);
      if ("error" in r) {
        queueMicrotask(() => cb.onFinish(r.error));
        return { kill: () => {} };
      }
      const turn = routed(original, r);
      // A side question asks nothing back: a one-shot process, whose copy of the conversation is not kept (`chatArgs`).
      if (turn.interactive && !turn.aside) return live.run(turn, cb, () => openLive(turn, r));
      const priced = turnCosts(deps.gateway!, r.run);
      return chatStream([...cli, ...chatArgs(turn)], turn, { ...cb, onEvent: (line) => cb.onEvent(priced(line)) }, true);
    },

    warm(original) {
      const r = route(original.model);
      if ("error" in r) return;
      const turn = routed(original, r);
      live.warm(turn, () => openLive(turn, r));
    },

    closeLive: () => live.closeAll(),
    retireLive: () => live.retire(),
    closeLiveSession: (sid) => live.closeSession(sid),

    transcript: (cwd, sid) => readHarnessTranscript(cwd, sid, home()),
  };
}
