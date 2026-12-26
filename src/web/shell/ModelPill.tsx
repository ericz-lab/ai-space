import type { AgentInfo, ModelChoice } from "../api.ts";
import { GATEWAY_RUNTIME, type GatewayChoices, gatewayModelName, gatewayModelOf, goneGatewayModel } from "../../space/runtimes/gateway-models.ts";
import { useLang } from "../i18n.ts";
import { reasonKey } from "../model-choices.tsx";
import { EFFORTS, EFFORT_KEY } from "../run-options.ts";
import { useShell } from "./context.ts";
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
export const isGone = (now: string, gateway: GatewayChoices | undefined): boolean => !!gatewayModelOf(now) && !gateway?.models.some((m) => m.value === now);

/**
 * The models a next message may use, the default marked: the runtimes' tiers, then the model gateway's
 * own. A conversation stays on the kind of model it began with (`locked`): the others are shown with why.
 */
export function modelItems(models: ModelChoice[], now: string, fallback: string, locked: string | null, t: T, onPick: (model: string) => void, gateway?: GatewayChoices): TalkMenuItem[] {
  const several = new Set(models.map((m) => m.runtime)).size > 1;
  const hint = (value: string, words: string) => [words, value === fallback ? t("talk.default") : ""].filter(Boolean).join(" · ") || undefined;
  return [
    // In force but not offered: a model named outright, or one a session began with before the tiers changed.
    ...(isGone(now, gateway) || (now && !gatewayModelOf(now) && !models.some((m) => m.value === now)) ? [{ key: now, label: nameOf(now, models), hint: hint(now, isGone(now, gateway) ? t("models.savedMissing") : ""), selected: true }] : []),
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
      hint: hint(m.value, `${t("talk.gateway")} · ${m.vendor}`),
      selected: m.value === now,
      disabled: !!locked && locked !== GATEWAY_RUNTIME,
      apart: i === 0 && models.length > 0,
      onPick: () => onPick(m.value),
    })),
  ];
}

const effortItems = (picked: string | null, t: T, onPick: (effort: string | null) => void): TalkMenuItem[] => [
  { key: "", label: t("talk.default"), selected: !picked, onPick: () => onPick(null) },
  ...EFFORTS.map((e) => ({ key: e, label: t(EFFORT_KEY[e]!), selected: picked === e, onPick: () => onPick(e) })),
];

/** In the message box: the model that answers, by its name, and how hard it thinks. `/model` and `/effort` open it. */
export default function ModelPill({ agent, settings, session = null, begun = false, onSettings, at, onAt }: {
  agent: AgentInfo | undefined;
  settings: { model: string | null; effort: string | null };
  /** What the conversation's session runs on, once read. */
  session?: Session;
  /** The conversation has a session, so it stays on its kind of model. */
  begun?: boolean;
  onSettings: (patch: { model?: string | null; effort?: string | null }) => void;
  at: "model" | "effort" | null;
  onAt: (at: "model" | "effort" | null) => void;
}) {
  const { t } = useLang();
  const { reload } = useShell();
  const models = agent?.modelOptions ?? [];
  const fallback = agent?.defaultModel ?? "";
  const now = modelNow(models, settings.model, session, fallback);
  const locked = begun ? (session?.runtime ?? (now.includes("/") ? now.split("/")[0]! : null)) : null;
  // The default is followed, not pinned, while no session holds another.
  const pick = (model: string) => onSettings({ model: model === fallback && !session?.model ? null : model });
  const name = now ? nameOf(now, models) : t("talk.model");
  const gateway = agent?.gateway;
  const gone = !!agent && isGone(now, gateway);
  // One quiet line: why another kind of model cannot take over, else why the gateway's models are not here.
  const others = models.some((m) => m.runtime !== locked) || (locked !== GATEWAY_RUNTIME && !!gateway?.models.length);
  const noClaude = gateway?.problem === "no-claude" && (!locked || locked === GATEWAY_RUNTIME);
  const foot = noClaude ? t("talk.gatewayNoClaude", { machine: agent?.peer ?? t("talk.thisMachine") }) : locked && others ? t("talk.nextTurn") : undefined;
  return (
    <TalkMenu
      className="tk-model"
      up
      align="end"
      label={now ? `${t("talk.model")}: ${name}${gone ? ` (${t("models.savedMissing")})` : ""}` : name}
      button={<><span>{name}</span>{gone && <small>{t("models.savedMissing")}</small>}</>}
      items={[
        ...modelItems(models, now, fallback, locked, t, pick, gateway),
        { key: "effort", label: t("talk.effort"), apart: models.length > 0 || !!gateway?.models.length, hint: t((settings.effort && EFFORT_KEY[settings.effort]) || "talk.default"), sub: { items: effortItems(settings.effort, t, (effort) => onSettings({ effort })) } },
      ]}
      foot={foot}
      at={at === "model" ? "" : at}
      onAt={(p) => {
        // The tiers' names may be newer than the page: a Space that just started reads them from the runtime.
        if (p !== null && at === null) reload();
        onAt(p === null ? null : p === "effort" ? "effort" : "model");
      }}
    />
  );
}
