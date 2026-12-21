import type { RealtimeTarget } from "../gateway/types.ts";
import { type Connect, GeminiLive, type LiveTuning } from "./gemini.ts";
import type { RealtimeAdapter } from "./types.ts";

/**
 * Which realtime model a Live Desk session talks to, and the adapter for its protocol
 * (docs/livedesk.md#configuration, docs/model-gateway.md#realtime). The model is
 * `SPACE_LIVEDESK_MODEL` when set, else the first model of kind realtime in gateway.yaml.
 */

/** What this needs of the built-in model gateway (`ModelGateway` has both). */
export type RealtimeSource = {
  realtime(id: string): RealtimeTarget | { error: string };
  realtimeModels(): string[];
};

/**
 * `model`: the `provider/model` that will answer (a group's member), what the session passes as
 * `RealtimeOpen.model` and writes in its ledger row; `provider`, for `ModelGateway.realtimeFailed`
 * and the price. The key stays inside the adapter.
 */
export type ResolvedRealtime = { adapter: RealtimeAdapter; model: string; provider: string };

export function resolveRealtime(gateway: RealtimeSource | undefined, id?: string, opts: { connect?: Connect; log?: (line: string) => void; tuning?: LiveTuning } = {}): ResolvedRealtime | { error: string } {
  if (!gateway) return { error: "this space has no built-in model gateway: add a provider with a realtime model to gateway.yaml" };
  const wanted = id?.trim() || gateway.realtimeModels()[0];
  if (!wanted) return { error: "gateway.yaml has no realtime model: add a provider with preset: gemini and a model of kind realtime (docs/model-gateway.md#realtime)" };
  const target = gateway.realtime(wanted);
  if ("error" in target) return target;
  switch (target.protocol) {
    case "gemini":
      return { adapter: new GeminiLive({ target, ...(opts.connect ? { connect: opts.connect } : {}), ...(opts.log ? { log: opts.log } : {}), ...(opts.tuning ? { tuning: opts.tuning } : {}) }), model: target.id, provider: target.provider };
  }
}

/** A voice that can answer, and which kind it is (the status and the boot log say it). */
export type VoiceChoice = { adapter: RealtimeAdapter; model: string; provider?: string; voice: "realtime" | "cascade" } | { error: string };

/**
 * Which voice a session gets (docs/livedesk.md#cascade, `SPACE_LIVEDESK_VOICE`): `realtime` and `cascade`
 * force one, and answer its own error; `auto` takes the realtime model when one resolves, else the cascade
 * when its model is set, else the realtime model's error with the cascade named as the other way.
 */
export function resolveVoice(o: { mode: "auto" | "realtime" | "cascade"; cascadeSet: boolean; realtime: () => ResolvedRealtime | { error: string }; cascade: () => { adapter: RealtimeAdapter; model: string } | { error: string } }): VoiceChoice {
  const realtime = (): VoiceChoice => {
    const r = o.realtime();
    return "error" in r ? r : { ...r, voice: "realtime" };
  };
  const cascade = (): VoiceChoice => {
    const c = o.cascade();
    return "error" in c ? c : { ...c, voice: "cascade" };
  };
  if (o.mode === "realtime") return realtime();
  if (o.mode === "cascade") return cascade();
  const r = realtime();
  if (!("error" in r)) return r;
  if (o.cascadeSet) return cascade();
  return { error: `${r.error}; or, with no realtime model, set SPACE_LIVEDESK_CASCADE_MODEL to a gateway chat model for the cascade (speech recognition, the chat model, speech synthesis: docs/livedesk.md#cascade)` };
}
