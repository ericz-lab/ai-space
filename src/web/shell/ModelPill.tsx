import type { AgentInfo, ModelChoice } from "../api.ts";
import { GATEWAY_RUNTIME, type GatewayChoices, gatewayModelName, gatewayModelOf, goneGatewayModel } from "../../space/runtimes/gateway-models.ts";
import { type Key, useLang } from "../i18n.ts";
import { reasonKey } from "../model-choices.tsx";
import { EFFORTS, EFFORT_KEY } from "../run-options.ts";
import { MAY_HAVE } from "../send-once.ts";
import { NOT_BEGUN } from "./start-session.ts";
import { useShell } from "./context.ts";
import { ONE_PICTURE } from "./talk-state.ts";
import { TalkMenu, type TalkMenuItem } from "./TalkMenu.tsx";

type T = ReturnType<typeof useLang>["t"];
type Session = { runtime?: string | null; model?: string | null } | null;

/** A model as it is named to the person: the one a tier stands for, else the name without its runtime. */
const nameOf = (value: string, models: ModelChoice[]) => {
  const gateway = gatewayModelOf(value);
  return gateway ? gatewayModelName(gateway) : (models.find((m) => m.value === value)?.model ?? value.slice(value.indexOf("/") + 1));
};

/** What a refused message says: that its model left the gateway, in the person's language; any other error as it came. */
export function refusal(error: string, t: T): string {
  if (error === MAY_HAVE) return t("chat.mayHave");
  if (error === NOT_BEGUN) return t("talk.notBegun");
  if (error === ONE_PICTURE) return t("talk.oneImage");
  const id = goneGatewayModel(error);
  return id ? t("talk.modelGone", { model: gatewayModelName(id) }) : error;
}

/**
 * The model the next message runs on: the person's pick, else the one the session keeps, else the
 * agent's default. "" when a machine tells none of them (an older peer).
 */
export function modelNow(models: ModelChoice[], picked: string | null, session: Session, fallback: string): string {
  if (picked) return picked;
  if (!session?.model) return fallback;
  return models.find((m) => m.runtime === session.runtime && m.model === session.model)?.value ?? (session.runtime ? `${session.runtime}/${session.model}` : session.model);
}

/** Whether `now` is a gateway's model that this machine offers no more. */
const isGone = (now: string, gateway: GatewayChoices | undefined): boolean => !!gatewayModelOf(now) && !gateway?.models.some((m) => m.value === now);

/**
 * Why the model in force cannot answer now, in a word or two; null when it can, or when nothing says so.
 * A runtime this machine leaves out is not there (docs/model-machines.md#inventory).
 */
export function whyNot(now: string, models: ModelChoice[], gateway: GatewayChoices | undefined): Key | null {
  if (!now) return null;
  if (gatewayModelOf(now)) {
    const m = gateway?.models.find((x) => x.value === now);
    return m ? (m.unavailable ? reasonKey(m.unavailable) : null) : "models.savedMissing";
  }
  const own = models.filter((m) => now === m.value || now.startsWith(`${m.runtime}/`));
  const reason = (own.find((m) => m.value === now) ?? own[0])?.unavailable;
  if (reason) return reasonKey(reason);
  return !own.length && models.length && now.includes("/") ? "models.savedMissing" : null;
}

/**
 * What a new conversation's messages name as their model: the person's pick while it can answer there,
 * else nothing, which is the agent's default. A default that cannot answer, or that an older peer does
 * not tell, gives way to a model that can: the default's tier on another runtime, else a middle one.
 */
export function modelToStart(agent: Pick<AgentInfo, "defaultModel" | "modelOptions" | "gateway"> | undefined, picked: string | null): string | null {
  const models = agent?.modelOptions;
  if (!models) return picked;
  if (picked && !whyNot(picked, models, agent.gateway)) return picked;
  const fallback = agent.defaultModel;
  if (fallback && !whyNot(fallback, models, agent.gateway)) return null;
  const can = models.filter((m) => !m.unavailable);
  const tier = models.find((m) => m.value === fallback)?.tier ?? "intermediate";
  return (can.find((m) => m.tier === tier) ?? can.find((m) => m.tier === "intermediate") ?? can[0] ?? agent.gateway?.models.find((m) => !m.unavailable))?.value ?? null;
}

/** Nothing of what this machine offers can be picked. Not known of an older peer, which lists nothing. */
export const noneUsable = (agent: Pick<AgentInfo, "modelOptions" | "gateway"> | undefined): boolean =>
  !!agent?.modelOptions && !agent.modelOptions.some((m) => !m.unavailable) && !agent.gateway?.models.some((m) => !m.unavailable);

/**
 * The models a next message may use, the default marked: the runtimes' tiers, then the model gateway's
 * own. A conversation stays on the kind of model it began with (`locked`): the others are shown with why.
 */
export function modelItems(models: ModelChoice[], now: string, fallback: string, locked: string | null, t: T, onPick: (model: string) => void, gateway?: GatewayChoices): TalkMenuItem[] {
  const several = new Set(models.map((m) => m.runtime)).size > 1;
  const hint = (value: string, words: string) => [words, value === fallback ? t("talk.default") : ""].filter(Boolean).join(" · ") || undefined;
  const not = whyNot(now, models, gateway);
  return [
    // In force but not offered: a model named outright, or one a session began with before the tiers changed.
    ...(isGone(now, gateway) || (now && !gatewayModelOf(now) && !models.some((m) => m.value === now)) ? [{ key: now, label: nameOf(now, models), hint: hint(now, not ? t(not) : ""), selected: true }] : []),
    ...models.map((m, i) => ({
      key: m.value,
      label: m.model,
      hint: m.unavailable ? t(reasonKey(m.unavailable)) : hint(m.value, several ? `${m.runtime} · ${t(`modelTier.${m.tier}`)}` : t(`modelTier.${m.tier}`)),
      selected: m.value === now,
      disabled: !!m.unavailable || (!!locked && m.runtime !== locked),
      apart: several && i > 0 && models[i - 1]!.runtime !== m.runtime,
      onPick: () => onPick(m.value),
    })),
    ...(gateway?.models ?? []).map((m, i) => ({
      key: m.value,
      label: gatewayModelName(m.model),
      title: m.model,
      hint: m.unavailable ? `${m.vendor} · ${t(reasonKey(m.unavailable))}` : hint(m.value, `${t("talk.gateway")} · ${m.vendor}`),
      selected: m.value === now,
      disabled: !!m.unavailable || !!locked && locked !== GATEWAY_RUNTIME,
      apart: i === 0 && models.length > 0,
      onPick: () => onPick(m.value),
    })),
  ];
}

const effortItems = (picked: string | null, t: T, onPick: (effort: string | null) => void): TalkMenuItem[] => [
  { key: "", label: t("talk.default"), selected: !picked, onPick: () => onPick(null) },
  ...EFFORTS.map((e) => ({ key: e, label: t(EFFORT_KEY[e]!), selected: picked === e, onPick: () => onPick(e) })),
];

/** What of it is open: its first page, or one of the two behind it. */
export type ModelMenuAt = "model" | "effort" | "where" | null;

/** In the message box: the model that answers, by its name, and how hard it thinks. `/model` and `/effort` open it. */
export default function ModelPill({ agent, settings, session = null, begun = false, where, onSettings, at, onAt }: {
  agent: AgentInfo | undefined;
  settings: { model: string | null; effort: string | null };
  /** What the conversation's session runs on, once read. */
  session?: Session;
  /** The conversation has a session, so it stays on its kind of model. */
  begun?: boolean;
  /** Where it runs, for an app on another machine (runs-on.ts). */
  where?: TalkMenuItem | undefined;
  onSettings: (patch: { model?: string | null; effort?: string | null }) => void;
  at: ModelMenuAt;
  onAt: (at: ModelMenuAt) => void;
}) {
  const { t } = useLang();
  const { reload } = useShell();
  const models = agent?.modelOptions ?? [];
  const fallback = agent?.defaultModel ?? "";
  const now = modelNow(models, settings.model, session, fallback);
  const locked = begun ? (session?.runtime ?? (now.includes("/") ? now.split("/")[0]! : null)) : null;
  // The default is followed, not pinned, while no session holds another.
  const pick = (model: string) => onSettings({ model: model === fallback && !session?.model ? null : model });
  // With nothing to pick, no model's name is shown as if it would answer.
  const none = noneUsable(agent);
  const name = none ? t("talk.pickModel") : now ? nameOf(now, models) : t("talk.model");
  const gateway = agent?.gateway;
  const not = agent && !none ? whyNot(now, models, gateway) : null;
  // One quiet line: why another kind of model cannot take over, else why the gateway's models are not here.
  const others = models.some((m) => m.runtime !== locked) || (locked !== GATEWAY_RUNTIME && !!gateway?.models.length);
  const noClaude = gateway?.problem === "no-claude" && (!locked || locked === GATEWAY_RUNTIME);
  const foot = noClaude ? t("talk.gatewayNoClaude", { machine: agent?.peer ?? t("talk.thisMachine") }) : none ? t("talk.setup.line") : locked && others ? t("talk.nextTurn") : undefined;
  return (
    <TalkMenu
      className={`tk-model${none ? " none" : ""}`}
      up
      align="end"
      label={now && !none ? `${t("talk.model")}: ${name}${not ? ` (${t(not)})` : ""}` : name}
      button={<><span>{name}</span>{not && <small>{t(not)}</small>}</>}
      items={[
        ...modelItems(models, now, fallback, locked, t, pick, gateway),
        { key: "effort", label: t("talk.effort"), apart: models.length > 0 || !!gateway?.models.length, hint: t((settings.effort && EFFORT_KEY[settings.effort]) || "talk.default"), sub: { items: effortItems(settings.effort, t, (effort) => onSettings({ effort })) } },
        ...(where ? [where] : []),
      ]}
      foot={foot}
      at={at === "model" ? "" : at}
      onAt={(p) => {
        // The tiers' names may be newer than the page: a Space that just started reads them from the runtime.
        if (p !== null && at === null) reload();
        onAt(p === null ? null : p === "effort" || p === "where" ? p : "model");
      }}
    />
  );
}
