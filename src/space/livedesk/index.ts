import { join } from "node:path";
import { probeHost } from "../desktop/helper.ts";
import type { ModelService } from "../model/service.ts";
import type { GatewayLink } from "../gateway/types.ts";
import { createLivedeskRoutes, delegateThrough, ledgerRow, LivedeskService, type OperatorChoice, operatorLedgerRow } from "./api.ts";
import { type LivedeskConfig, loadLivedeskConfig } from "./config.ts";
import { FakeDeskHost } from "./fake_host.ts";
import { FAKE_MODEL, FAKE_OPERATOR, FakeModel, FakeOperatorModel } from "./fake_model.ts";
import { LIVE_TUNING } from "./gemini.ts";
import { gatewayOperatorModel } from "./operator.ts";
import { openDeskHost } from "./host.ts";
import { type RealtimeSource, resolveRealtime } from "./model.ts";
import type { Price } from "../prices/price.ts";
import { buildTools } from "./tools/index.ts";
import { traceFiles } from "./trace.ts";

export { LIVEDESK_DELEGATE_TAG } from "./api.ts";

/**
 * Live Desk as the Server boots it (docs/livedesk.md): the configuration from the .env, the realtime model
 * through the built-in gateway, the desktop helper as the host, the tools, `delegate` on the Space's default
 * runtime, one ledger row per session. `src/index.ts` adds `routes` to its table and calls `service.stop()`.
 *
 * `SPACE_LIVEDESK_FAKE=1` is the dry run (docs/livedesk.md#trying-it-without-a-model): the scripted model of
 * fake_model.ts and a `FakeDeskHost` that only records, so nothing on this screen is touched, no key is
 * needed, no permission asked and no ledger row written.
 *
 * `SPACE_LIVEDESK_TRACE=1` writes each session's trace (trace.ts) to `<data dir>/livedesk/trace/<session id>.jsonl`,
 * the newest 20 kept. Read here rather than in config.ts: it is a debug switch of the session core alone.
 */
export function createLivedesk(opts: {
  env: Record<string, string | undefined>;
  /** The workspace's data directory (the desktop keeps the Wayland restore token there). */
  dataDir: string;
  /** The built-in model gateway: realtime targets, a failed provider's rest, prices. */
  gateway: (RealtimeSource & { realtimeFailed(provider: string, message: string): void; priceOf(served: string): Price | undefined | null; providerOff(name: string): string | undefined; link: Pick<GatewayLink, "base" | "issue" | "trace" | "provider" | "kindsOf"> }) | undefined;
  model: Pick<ModelService, "run" | "overBudget" | "recordRefused" | "recordExternal">;
  /** The model a delegated task runs on (`AppModels.resolve(SPACE_APP, LIVEDESK_DELEGATE_TAG)`). */
  delegateModel: () => string;
  localViewer: (req: Request, server: unknown) => boolean;
  log?: (line: string) => void;
}): { service: LivedeskService; routes: ReturnType<typeof createLivedeskRoutes> } {
  const log = opts.log ?? ((l: string) => console.log(`[livedesk] ${l}`));
  const { config, warnings } = loadLivedeskConfig(opts.env);
  for (const w of warnings) console.warn(`[livedesk] ${w}`);
  const delegate = delegateThrough(opts.model, opts.delegateModel);
  const fake = config.fake;
  const trace = opts.env.SPACE_LIVEDESK_TRACE === "1" ? traceFiles(join(opts.dataDir, "livedesk", "trace"), log) : undefined;
  const service = new LivedeskService({
    config,
    resolveModel: fake ? () => ({ adapter: new FakeModel({ log }), model: FAKE_MODEL }) : () => resolveRealtime(opts.gateway, config.model, { log, tuning: { ...LIVE_TUNING, endSilenceMs: config.endSilenceMs } }),
    openHost: fake ? async () => new FakeDeskHost({ viewOnly: config.viewOnly }) : () => openDeskHost({ dataDir: opts.dataDir, env: opts.env, viewOnly: config.viewOnly, log }),
    tools: (operator) => buildTools({ viewOnly: config.viewOnly, denyApps: config.denyApps, foreground: config.foreground, privateInput: config.privateInput, borrowPointer: config.borrowPointer, briefFront: config.briefFront, operator, delegate }),
    resolveOperator: fake ? () => ({ model: FAKE_OPERATOR, make: () => new FakeOperatorModel(undefined, 600) }) : () => resolveOperator(opts.gateway, config, operatorLedgerRow(opts.model)),
    // What the desktop's own probe says a capture needs; an encoder for video is not one of Live Desk's needs.
    probe: fake ? async () => [] : async () => {
      const p = await probeHost(process.platform, opts.env, { requestPermissions: false });
      // With capture, what is still missing is the Accessibility grant for input (2026-12-17: the status said nothing).
      return p.missing;
    },
    ...(fake ? {} : { record: ledgerRow(opts.model, (served) => opts.gateway?.priceOf(served)) }),
    modelFailed: (provider, message) => opts.gateway?.realtimeFailed(provider, message),
    ...(trace ? { trace } : {}),
    log,
  });
  if (config.enabled) log(`on${fake ? ", a dry run (SPACE_LIVEDESK_FAKE: no model, the screen untouched)" : ""}${config.viewOnly ? ", view only" : ""}${config.operatorModel && config.operator ? `, Operator ${config.operatorModel}` : ", single-model"}${trace ? ", traced" : ""}; idle ${config.idleMs / 1000} s, max ${config.maxMs / 60_000} min`);
  return { service, routes: createLivedeskRoutes({ service, localViewer: opts.localViewer }) };
}

/**
 * The Operator's model (docs/livedesk.md#the-operator): `SPACE_LIVEDESK_OPERATOR_MODEL`, a gateway model the
 * gateway forwards OpenAI Chat to (a provider with an `openai` base, the model of kind text). None set, or
 * `SPACE_LIVEDESK_OPERATOR=0`: single-model mode. Set but unusable: an error, so the session is refused
 * rather than silently running another way than the one asked for.
 */
export function resolveOperator(gateway: Parameters<typeof createLivedesk>[0]["gateway"], config: Pick<LivedeskConfig, "operatorModel" | "operator" | "operatorEffort">, record?: Parameters<typeof gatewayOperatorModel>[0]["record"]): OperatorChoice {
  const id = config.operatorModel;
  if (!id) return { off: "SPACE_LIVEDESK_OPERATOR_MODEL is not set: the voice model acts on the screen itself (single-model mode)" };
  if (!config.operator) return { off: "SPACE_LIVEDESK_OPERATOR=0: the voice model acts on the screen itself (single-model mode)" };
  if (!gateway) return { error: `the Operator model ${id} needs the built-in model gateway, and this space has none` };
  const slash = id.indexOf("/");
  const name = id.slice(0, slash);
  const provider = gateway.link.provider(name);
  if (!provider) return { error: `the Operator model ${id}: no provider ${name} in gateway.yaml` };
  const off = gateway.providerOff(name);
  if (off) return { error: `the Operator model ${id}: provider ${name} is off (${off})` };
  if (!provider.openai) return { error: `the Operator model ${id}: provider ${name} has no openai base, which the Operator's chat requests need` };
  const kinds = gateway.link.kindsOf(id);
  if (kinds && !kinds.includes("text")) return { error: `the Operator model ${id} is a ${kinds.join("/")} model, not a chat model` };
  return { model: id, make: () => gatewayOperatorModel({ link: gateway.link, model: id, ...(config.operatorEffort ? { effort: config.operatorEffort } : {}), ...(record ? { record } : {}) }) };
}
