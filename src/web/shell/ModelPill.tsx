import { type ReactNode, useState } from "react";
import type { AgentInfo, ModelChoice } from "../api.ts";
import { GATEWAY_RUNTIME, GATEWAY_RUNTIMES, type GatewayChoices, type HarnessKind, gatewayModelName, gatewayModelOf, gatewayPick, goneGatewayModel, harnessFor } from "../../space/runtimes/gateway-models.ts";
import { type Key, useLang } from "../i18n.ts";
import { reasonKey } from "../model-choices.tsx";
import { EFFORTS, EFFORT_KEY } from "../run-options.ts";
import { MAY_HAVE } from "../send-once.ts";
import { NOT_BEGUN } from "./start-session.ts";
import { useShell } from "./context.ts";
import HarnessInstall from "./HarnessInstall.tsx";
import { ONE_PICTURE } from "./talk-state.ts";
import { TalkMenu, type TalkMenuItem } from "./TalkMenu.tsx";

type T = ReturnType<typeof useLang>["t"];
type Session = { runtime?: string | null; model?: string | null } | null;

/** A model as it is named to the person: the one a tier stands for, else the name without its runtime. */
const nameOf = (value: string, models: ModelChoice[], gateway?: GatewayChoices) => {
  const api = apiModelOf(value, models, gateway);
  return api ? gatewayModelName(api) : (models.find((m) => m.value === value)?.model ?? value.slice(value.indexOf("/") + 1));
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

/** The gateway's `provider/model` that `now` stands for, whichever harness runs it; undefined for a subscription's model. */
export function apiModelOf(now: string, models: ModelChoice[], gateway: GatewayChoices | undefined): string | undefined {
  const own = gatewayModelOf(now);
  if (own) return own;
  const tier = models.find((m) => m.value === now);
  if (tier) return tier.from?.by === "gateway" ? tier.model : undefined;
  const slash = now.indexOf("/");
  const id = now.slice(slash + 1);
  return gateway?.runs?.[now.slice(0, slash)] && id.includes("/") ? id : undefined;
}

/** The harness a pick runs on, when it is one of the gateway's models. An older peer has Claude Code only. */
const harnessOf = (now: string, gateway: GatewayChoices | undefined): HarnessKind | undefined => {
  const runtime = now.split("/")[0]!;
  return gateway?.runs?.[runtime] ?? (runtime === GATEWAY_RUNTIME ? "claude-code" : undefined);
};

const HARNESS_KEY = "talk-harness";
/** What the person had API models run with last, on this browser. */
const readHarness = (): HarnessKind | null => {
  const v = typeof localStorage === "undefined" ? null : localStorage.getItem(HARNESS_KEY);
  return v === "space-harness" || v === "claude-code" ? v : null;
};

/** The harness the next API model runs on: the one in force, else the person's last, else the machine's own first choice. */
export function harnessNow(now: string, gateway: GatewayChoices, last: HarnessKind | null): HarnessKind {
  const there = (k: HarnessKind | null | undefined) => (k && k !== gateway.missing ? k : undefined);
  return there(harnessOf(now, gateway)) ?? there(last) ?? harnessOf((gateway.models.find((m) => !m.only) ?? gateway.models[0])?.value ?? "", gateway) ?? "space-harness";
}

/** A gateway's model nobody picked, on the harness the person had last; anything else as it is. */
export function onLastHarness(value: string | null | undefined, gateway: GatewayChoices | undefined, last = readHarness()): string | null {
  const id = gatewayModelOf(value);
  return id && gateway?.runs && last && last !== gateway.missing ? gatewayPick(id, GATEWAY_RUNTIMES[harnessFor(id, last, gateway)]) : (value ?? null);
}

/**
 * Why the model in force cannot answer now, in a word or two; null when it can, or when nothing says so.
 * A runtime this machine leaves out is not there (docs/model-machines.md#inventory).
 */
export function whyNot(now: string, models: ModelChoice[], gateway: GatewayChoices | undefined): Key | null {
  if (!now) return null;
  const offered = models.find((m) => m.value === now);
  const id = offered ? undefined : apiModelOf(now, models, gateway);
  if (id) {
    const m = gateway?.models.find((x) => x.model === id);
    const kind = harnessOf(now, gateway);
    if (!m || kind === gateway?.missing || (m.only && kind && m.only !== kind)) return "models.savedMissing";
    return m.unavailable ? reasonKey(m.unavailable) : null;
  }
  const own = models.filter((m) => now === m.value || now.startsWith(`${m.runtime}/`));
  const reason = (offered ?? own[0])?.unavailable;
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

/** The subscriptions, in the order they are shown; one not named here comes after them. */
const SUBSCRIPTIONS = ["Claude", "ChatGPT", "Antigravity", "DeepSeek"];
const placeOf = (source: string) => (SUBSCRIPTIONS.indexOf(source) + 1 || SUBSCRIPTIONS.length + 1);

const inGroups = <T,>(list: T[], of: (x: T) => string): T[][] => {
  const groups = new Map<string, T[]>();
  for (const x of list) groups.set(of(x), [...(groups.get(of(x)) ?? []), x]);
  return [...groups.values()];
};

/** What the API part's heading needs: the harness in force, and the way to another. */
type HarnessMenu = { kind: HarnessKind; onPick: (kind: HarnessKind) => void; install?: ReactNode };

/**
 * The models a next message may use, each once, by its own name and whose it is: the subscriptions', a group for each, then
 * the API's, a group for each vendor. What runs the API's is one choice for them all, in the heading. A conversation stays
 * on the kind of model it began with (`locked`): the others are shown greyed.
 */
export function modelItems(models: ModelChoice[], now: string, fallback: string, locked: string | null, t: T, onPick: (model: string) => void, gateway?: GatewayChoices, harness?: HarnessMenu): TalkMenuItem[] {
  const hint = (words: string, isDefault: boolean) => [words, isDefault ? t("talk.default") : ""].filter(Boolean).join(" · ") || undefined;
  const byOf = (m: ModelChoice) => m.from?.by ?? "subscription";
  const names = new Map(models.filter((m) => byOf(m) !== "gateway").map((m) => [m.runtime, m.from?.name ?? m.runtime]));
  // Two runtimes on one subscription are told apart by their own names.
  const nameFor = (runtime: string) => {
    const name = names.get(runtime)!;
    return [...names.values()].filter((n) => n === name).length > 1 && name !== runtime ? `${name} (${runtime})` : name;
  };
  const rowsOf = (group: ModelChoice[], first: boolean): TalkMenuItem[] =>
    // Several tiers may stand for one model: one row, which keeps the value that is in force or the default.
    inGroups(group, (m) => m.model).map((same, i) => {
      const m = same.find((x) => x.value === now) ?? same.find((x) => x.value === fallback) ?? same[0]!;
      return {
        key: m.value,
        label: m.model,
        hint: m.unavailable ? `${nameFor(m.runtime)} · ${t(reasonKey(m.unavailable))}` : hint(nameFor(m.runtime), same.some((x) => x.value === fallback)),
        selected: same.some((x) => x.value === now),
        disabled: !!m.unavailable || (!!locked && m.runtime !== locked),
        apart: i === 0 && !first,
        onPick: () => onPick(m.value),
      };
    });
  const groupsOf = (by: "subscription" | "api") => inGroups(models.filter((m) => byOf(m) === by), (m) => m.runtime);
  const subscriptions = groupsOf("subscription").sort((a, b) => placeOf(a[0]!.from?.name ?? "") - placeOf(b[0]!.from?.name ?? ""));
  const vendors = inGroups(gateway?.models ?? [], (m) => m.model.slice(0, m.model.indexOf("/")));
  const others = groupsOf("api");
  const id = apiModelOf(now, models, gateway);
  const standard = apiModelOf(fallback, models, gateway);
  const lockedApi = !!locked && harnessOf(locked, gateway) !== undefined;
  // A conversation goes on in the runtime it began in.
  const pickOf = (m: GatewayChoices["models"][number]) => (m.model === standard && !lockedApi && harness?.kind === harnessOf(fallback, gateway) ? fallback : !gateway?.runs ? m.value : gatewayPick(m.model, lockedApi ? locked! : GATEWAY_RUNTIMES[harnessFor(m.model, harness?.kind ?? harnessNow(now, gateway, null), gateway)]));
  // One that Claude Code cannot run is not for a conversation that began in it.
  const elsewhere = (m: GatewayChoices["models"][number]) => lockedApi && !!m.only && m.only !== harnessOf(locked!, gateway);
  const only = id ? gateway?.models.find((m) => m.model === id)?.only : undefined;
  const not = whyNot(now, models, gateway);
  const listed = id ? gateway?.models.some((m) => m.model === id) : models.some((m) => m.value === now && byOf(m) !== "gateway");
  const KINDS: { kind: HarnessKind; name: string; says: Key }[] = [{ kind: "space-harness", name: "Space", says: "talk.runBuiltIn" }, { kind: "claude-code", name: "Claude Code", says: "talk.runKeys" }];
  const runs = harness && gateway?.runs && vendors.length ? { hint: t("talk.runWith", { name: KINDS.find((k) => k.kind === harness.kind)!.name }), ...(locked ? {} : { sub: { label: t("talk.runTitle"), items: KINDS.map(({ kind, name, says }): TalkMenuItem => (kind === gateway.missing ? { key: kind, label: name, body: harness.install } : { key: kind, label: name, says: only && only !== kind ? t("talk.runNotThis") : t(says), selected: kind === harness.kind, disabled: !!only && only !== kind, back: true, onPick: () => harness.onPick(kind) })) } }) } : {};
  return [
    // In force but not offered: a model named outright, or one a session began with before the list changed.
    ...(now && !listed ? [{ key: now, label: nameOf(now, models, gateway), hint: hint(not ? t(not) : "", now === fallback), selected: true }] : []),
    ...(subscriptions.length ? [{ key: "subscriptions", label: t("talk.subscriptions"), head: true }] : []),
    ...subscriptions.flatMap((g, i) => rowsOf(g, i === 0)),
    ...(vendors.length || others.length ? [{ key: "harness", label: t("talk.api"), head: true, ...runs }] : []),
    ...vendors.flatMap((g, i) =>
      g.map((m, j): TalkMenuItem => ({
        key: m.value,
        label: gatewayModelName(m.model),
        title: m.model,
        hint: m.unavailable ? `${m.vendor} · ${t(reasonKey(m.unavailable))}` : hint(m.vendor, m.model === standard),
        selected: m.model === id,
        disabled: !!m.unavailable || (!!locked && !lockedApi) || elsewhere(m),
        apart: j === 0 && i > 0,
        onPick: () => onPick(pickOf(m)),
      })),
    ),
    ...others.flatMap((g, i) => rowsOf(g, i === 0 && !vendors.length)),
  ];
}

const effortItems = (picked: string | null, t: T, onPick: (effort: string | null) => void): TalkMenuItem[] => [
  { key: "", label: t("talk.default"), selected: !picked, onPick: () => onPick(null) },
  ...EFFORTS.map((e) => ({ key: e, label: t(EFFORT_KEY[e]!), selected: picked === e, onPick: () => onPick(e) })),
];

/** What of it is open: its first page, or one of the two behind it. */
export type ModelMenuAt = "model" | "effort" | "harness" | "where" | null;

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
  const gateway = agent?.gateway;
  const name = none ? t("talk.pickModel") : now ? nameOf(now, models, gateway) : t("talk.model");
  const [last, setLast] = useState(readHarness);
  const harness: HarnessMenu | undefined = gateway && {
    kind: (locked ? harnessOf(locked, gateway) : undefined) ?? harnessNow(now, gateway, last),
    onPick: (kind) => {
      localStorage.setItem(HARNESS_KEY, kind);
      setLast(kind);
      // The API model in force goes over to it; a subscription's has its own.
      const id = apiModelOf(now, models, gateway);
      if (id && gateway.models.some((m) => m.model === id)) pick(gatewayPick(id, GATEWAY_RUNTIMES[kind]));
    },
    install: <HarnessInstall peer={agent?.peer ?? null} />,
  };
  const not = agent && !none ? whyNot(now, models, gateway) : null;
  // One quiet line: why another kind of model cannot take over, else why the gateway's models are not here.
  const others = models.some((m) => m.runtime !== locked) || !!gateway?.models.length;
  const noClaude = !!locked && harnessOf(locked, gateway) === "claude-code" && (gateway?.missing === "claude-code" || gateway?.problem === "no-claude");
  const foot = noClaude ? t("talk.gatewayNoClaude", { machine: agent?.peer ?? t("talk.thisMachine") }) : none ? t("talk.setup.line") : locked && others ? t("talk.nextTurn") : undefined;
  return (
    <TalkMenu
      className={`tk-model${none ? " none" : ""}`}
      up
      align="end"
      label={now && !none ? `${t("talk.model")}: ${name}${not ? ` (${t(not)})` : ""}` : name}
      button={<><span>{name}</span>{not && <small>{t(not)}</small>}</>}
      items={modelItems(models, now, fallback, locked, t, pick, gateway, harness)}
      tail={[
        { key: "effort", label: t("talk.effort"), hint: t((settings.effort && EFFORT_KEY[settings.effort]) || "talk.default"), sub: { items: effortItems(settings.effort, t, (effort) => onSettings({ effort })) } },
        ...(where ? [where] : []),
      ]}
      foot={foot}
      at={at === "model" ? "" : at}
      onAt={(p) => {
        // The tiers' names may be newer than the page: a Space that just started reads them from the runtime.
        if (p !== null && at === null) reload();
        onAt(p === null ? null : p === "effort" || p === "harness" || p === "where" ? p : "model");
      }}
    />
  );
}
