import { isAbsolute } from "node:path";
import type { ClaudeSettingsFiles } from "./claude-settings.ts";
import type { GatewayLink } from "../gateway/types.ts";
import { createAcp } from "./acp.ts";
import { createAgyCli } from "./agy-cli.ts";
import { createAnthropicApi } from "./anthropic-api.ts";
import { createClaudeCode } from "./claude-code.ts";
import { createCodexCli } from "./codex-cli.ts";
import { createDeepseekHarness } from "./deepseek-harness.ts";
import { createSpaceHarness } from "./space-harness.ts";
import { KIND_TRAITS } from "./kinds.ts";
import { overGatewayTiers } from "./gateway-env.ts";
import { GATEWAY_RUNTIME, HARNESS_RUNTIME, gatewayModelElsewhere, gatewayModelGone, gatewayPick, isGatewayRuntime, type GatewayChoices, type HarnessKind } from "./gateway-models.ts";
import { MACHINE_NAME_PATTERN, MODEL_TIERS, RUNTIME_NAME_PATTERN, type MachineSpec, type ModelTier, type TierModels, type ChatFeatures, type RuntimeAdapter, type RuntimeSpec, type RuntimesConfig } from "./types.ts";

/**
 * The configured runtimes by name, and the rule that turns a model string
 * into one of them: `runtime/model` names the runtime, a bare model goes to
 * the default, and is an error when there is no default. Unknown names are errors the callers turn into 400s or 501s;
 * nothing falls back silently to another runtime.
 *
 * A model may also name a machine: `box:codex/basic` (docs/model-machines.md). The machine is an
 * ssh login under `machines:`, whose answers this space's own adapter runs over ssh, or a peer,
 * whose adapter the peers module supplies (`attachRemote`): the peer resolves the tier itself.
 */
export type RegistryDeps = {
  fetch?: typeof fetch;
  /** The built-in model gateway, for runtimes with `gateway: space` (docs/model-gateway.md). */
  gateway?: GatewayLink;
  /** Where its processes' settings files go; the caller sweeps it at boot. */
  claudeSettings?: ClaudeSettingsFiles;
};

/** Runtimes on other spaces (the peers): an adapter for `machine:runtime`, or why there is none. */
export type RemoteRuntimes = {
  names(): string[];
  adapter(machine: string, runtime: string): RuntimeAdapter | { error: string };
  /** What each peer offers, with its tier names, for the panel's model choices; `availability` from the peer's own probe. */
  offered(): { machine: string; runtime: string; kind: string; image: boolean; tiers: TierModels; availability?: OptionAvailability }[];
};

/**
 * Whether a runtime on a machine can be offered as a choice (docs/model-machines.md#inventory):
 * `missing` leaves it out, `disabled` shows it greyed with the reason, `ok` (or unknown) offers it.
 */
export type OptionAvailability = { state: "ok" } | { state: "missing" } | { state: "disabled"; reason: "signed-out" | "offline" };
/** `machine` is "" for this space. */
export type AvailabilityOf = (machine: string, runtime: string) => OptionAvailability;

/** A model choice; `unavailable` says why it is shown but cannot be picked. */
export type TierOption = { value: string; runtime: string; tier: ModelTier; model: string; capabilities: RuntimeAdapter["capabilities"]; unavailable?: "signed-out" | "offline" };

/** A model choice on another machine: `machine:runtime/tier`. */
export type MachineTierOption = TierOption & { machine: string };

/** Whether a runtime's answers can run on another machine's login: its kind can, and it does not go through a model gateway here. */
function runsOverSsh(spec: RuntimeSpec): boolean {
  return KIND_TRAITS[spec.kind].overSsh && !(spec.kind === "claude-code" && (spec.gatewayUrl || spec.gatewayProblem || spec.gateway));
}

/** `machine:runtime/model` → its parts; `undefined` when the string names no machine. */
export function splitMachine(model: string): { machine: string; runtime: string; model: string } | undefined {
  const slash = model.indexOf("/");
  if (slash < 0) return undefined;
  const head = model.slice(0, slash);
  const colon = head.indexOf(":");
  if (colon < 0) return undefined;
  return { machine: head.slice(0, colon), runtime: head.slice(colon + 1), model: model.slice(slash + 1) };
}

export type RuntimeView = { name: string; kind: string; backend: string; capabilities: RuntimeAdapter["capabilities"]; features?: ChatFeatures; default: boolean };

/**
 * Operator vocabulary: basic/基础, junior/初级, intermediate/中级, advanced/高级.
 * Codex's names are only the fallback: at boot its tiers come from the installed
 * CLI's catalogue (codex-upgrade.ts, `applyCatalogTiers`), and runtimes.yaml pins win over both.
 */
export const TIER_DEFAULTS: Partial<Record<RuntimeSpec["kind"], TierModels>> = {
  "claude-code": { basic: "haiku", junior: "sonnet", intermediate: "opus", advanced: "fable" },
  "codex-cli": { basic: "gpt-6-luna", junior: "gpt-5.6-terra", intermediate: "gpt-6.1-sol", advanced: "gpt-6-astra" },
  // DeepSeek Harness has two routes: flash serves basic, junior and the default intermediate; only advanced is pro.
  "deepseek-harness": { basic: "deepseek-flash", junior: "deepseek-flash", intermediate: "deepseek-flash", advanced: "deepseek-v4-pro" },
  // Antigravity CLI native Gemini 4 models (chat & agent runs only; never complete).
  "agy-cli": { basic: "gemini-4-hydrogen-medium", junior: "gemini-4-carbon-medium", intermediate: "gemini-4-neon-high", advanced: "gemini-4-neon-xhigh" },
};

/** A runtime's tiers before `models:`. An ACP agent stands under its own name for whatever model it runs on, so one without `models:` can be chosen. */
const tierDefaults = (spec: RuntimeSpec): TierModels => (spec.kind === "acp" ? { intermediate: spec.name } : { ...TIER_DEFAULTS[spec.kind] });

/**
 * A runtime's configuration as it applies on a `machines:` login: without what names this machine's
 * files or its own ssh host. A `bin` with an absolute path (setup writes the one it found here)
 * becomes the kind's command name on the far login shell's PATH, and `home` the far CLI's own.
 */
export function specOnMachine<T extends RuntimeSpec>(spec: T): T {
  const { home: _h, sshHost: _s, ...rest } = spec as T & { home?: string; sshHost?: string };
  if ("bin" in rest && (rest.bin as string[]).some((w) => isAbsolute(w))) rest.bin = [];
  return rest as unknown as T;
}

export class RuntimeRegistry {
  private readonly byName = new Map<string, RuntimeAdapter>();
  private readonly models = new Map<string, TierModels>();
  private readonly specs = new Map<string, RuntimeSpec>();
  private readonly machines = new Map<string, MachineSpec>();
  private readonly machineAdapters = new Map<string, RuntimeAdapter>();
  private readonly fallback = new Map<string, string[]>();
  private remote: RemoteRuntimes | undefined;
  private availability: AvailabilityOf | undefined;
  private foundClaude: (() => string | undefined) | undefined;
  /** The gateway's own models' runtime, by the command it starts; each may still hold live conversations. */
  private readonly ofGateway = new Map<string, RuntimeAdapter>();
  /** The runtimes of a configuration that was replaced: turns may still run on them. */
  private readonly retired: RuntimeAdapter[] = [];
  private readonly deps: RegistryDeps;
  private byDefault: RuntimeAdapter | undefined;

  constructor(config: RuntimesConfig, deps: RegistryDeps = {}) {
    this.deps = deps;
    this.load(config);
  }

  /** Where a bare model name goes; undefined when every model must name its runtime. */
  get default(): RuntimeAdapter | undefined {
    return this.byDefault;
  }

  /** Run another configuration in place of this one: of a workspace that had none (model/unchosen.ts). A turn that runs goes on where it began; the gateway's own models' runtime does not change. */
  reset(config: RuntimesConfig): void {
    const old = [...this.byName.values(), ...this.machineAdapters.values()];
    for (const r of old) r.retireLive?.();
    this.retired.push(...old.filter((r) => r.closeLive));
    for (const m of [this.byName, this.specs, this.models, this.machines, this.machineAdapters, this.fallback]) m.clear();
    this.load(config);
  }

  private load(config: RuntimesConfig): void {
    for (const m of config.machines ?? []) {
      if (this.machines.has(m.name)) throw new Error(`duplicate machine name: ${m.name}`);
      this.machines.set(m.name, m);
    }
    for (const spec of config.runtimes) {
      if (this.byName.has(spec.name)) throw new Error(`duplicate runtime name: ${spec.name}`);
      const adapter = createAdapter(spec, this.deps);
      // A runtime's own ssh (the older shape): its answers run on that host, and the ledger says so.
      const sshHost = "sshHost" in spec ? spec.sshHost : undefined;
      this.byName.set(spec.name, sshHost ? { ...adapter, machine: sshHost } : adapter);
      this.specs.set(spec.name, spec);
      // Claude Code through another gateway: a pinned tier is that gateway's id, an unpinned one Claude Code's own alias.
      this.models.set(spec.name, { ...tierDefaults(spec), ...spec.models });
    }
    for (const [key, list] of Object.entries(config.fallback ?? {})) this.fallback.set(key, [...list]);
    if (config.default === undefined) this.byDefault = undefined;
    else {
      const def = this.byName.get(config.default);
      if (!def) throw new Error(`default runtime is not configured: ${config.default}`);
      this.byDefault = def;
    }
  }

  /**
   * One more runtime while ai-space runs, as Settings or the start page wrote it to runtimes.yaml. False when the
   * name is taken. It is not the default; the next probe gives it a status.
   */
  add(spec: RuntimeSpec): boolean {
    if (this.byName.has(spec.name)) return false;
    this.byName.set(spec.name, createAdapter(spec, this.deps));
    this.specs.set(spec.name, spec);
    this.models.set(spec.name, { ...tierDefaults(spec), ...spec.models });
    return true;
  }

  /** Tier models read from a runtime's own catalogue; the runtimes.yaml `models` pins still win. */
  applyCatalogTiers(name: string, tiers: TierModels): void {
    const spec = this.specs.get(name);
    if (spec) this.models.set(name, { ...tierDefaults(spec), ...tiers, ...spec.models });
  }

  /** A runtime by name, the two of the gateway's own models (gateway-models.ts) too, which no list here names. */
  get(name: string): RuntimeAdapter | undefined {
    return isGatewayRuntime(name) ? this.gatewayRuntime(name) : this.byName.get(name);
  }

  /** Hand over where Claude Code is on this machine when no runtime of runtimes.yaml names one: the gateway's own models run in it. */
  setClaude(found: () => string | undefined): void {
    this.foundClaude = found;
  }

  /** The configured Claude Code of this machine, unless a probe found it missing. */
  private ownClaude(): Extract<RuntimeSpec, { kind: "claude-code" }> | undefined {
    for (const spec of this.specs.values()) if (spec.kind === "claude-code" && !spec.sshHost && this.availability?.("", spec.name).state !== "missing") return spec;
    return undefined;
  }

  /** The Claude Code the gateway's own models run in: a configured one, else the one found here. */
  private claudeCommand(): string[] | undefined {
    const own = this.ownClaude();
    if (own) return own.bin;
    const found = this.foundClaude?.();
    return found ? [found] : undefined;
  }

  /**
   * A runtime of the gateway's own models: Claude Code through the gateway, or ai-space's own harness. Both are there
   * whenever this space has a gateway, also without a model or a Claude Code, so that what was said on one stays readable.
   */
  private gatewayRuntime(name: string): RuntimeAdapter | undefined {
    const gateway = this.deps.gateway;
    if (!gateway) return undefined;
    if (name === HARNESS_RUNTIME) {
      let harness = this.ofGateway.get(name);
      // A configured one's command and sessions are this one's too.
      const spec = [...this.specs.values()].find((s) => s.kind === "space-harness");
      if (!harness) this.ofGateway.set(name, (harness = createSpaceHarness({ name, kind: "space-harness", gateway: "space", ...(spec?.bin ? { bin: spec.bin } : {}), ...(spec?.home ? { home: spec.home } : {}) }, { gateway, own: true })));
      return harness;
    }
    const bin = this.claudeCommand() ?? [];
    const own = this.ownClaude();
    const key = JSON.stringify([bin, own?.chatArgs, own?.claudeAiPages, own?.transcriptHome]);
    let adapter = this.ofGateway.get(key);
    if (!adapter) {
      adapter = createClaudeCode({ name: GATEWAY_RUNTIME, kind: "claude-code", bin, chatArgs: own?.chatArgs ?? [], ...(own?.claudeAiPages ? { claudeAiPages: true } : {}), ...(own?.transcriptHome ? { transcriptHome: own.transcriptHome } : {}), gateway: "space" }, { gateway, own: true, settings: this.deps.claudeSettings });
      this.ofGateway.set(key, adapter);
    }
    return adapter;
  }

  /** Whose model a gateway id (`provider/model`) is, as the model menu names the vendor; undefined for a group, which has several. */
  gatewayVendor(id: string): string | undefined {
    const provider = id.slice(0, id.indexOf("/") + 1);
    return provider ? (this.deps.gateway?.chatModels().find((m) => m.id.startsWith(provider))?.vendor ?? provider.slice(0, -1)) : undefined;
  }

  /** What a conversation may pick from the gateway now (docs/model-gateway.md#in-a-conversation); undefined when it has no model for one. */
  gatewayChoices(): GatewayChoices | undefined {
    const models = this.deps.gateway?.chatModels() ?? [];
    if (!models.length) return undefined;
    const claude = this.claudeCommand() !== undefined;
    const byDefault = claude ? GATEWAY_RUNTIME : HARNESS_RUNTIME;
    return {
      models: models.map(({ id, vendor, only, refused }) => ({ value: gatewayPick(id, only ? HARNESS_RUNTIME : byDefault), model: id, vendor, ...(only ? { only } : {}), ...(refused ? { unavailable: "key-refused" as const } : {}) })),
      runs: { ...this.gatewayHarnesses(), [HARNESS_RUNTIME]: "space-harness", [GATEWAY_RUNTIME]: "claude-code" },
      ...(claude ? {} : { missing: "claude-code" as const }),
    };
  }

  /** The configured runtimes that answer through the built-in gateway, with the harness each one is. */
  private gatewayHarnesses(): Record<string, HarnessKind> {
    return Object.fromEntries([...this.specs.values()].flatMap((s) => (s.kind === "space-harness" || (s.kind === "claude-code" && s.gateway === "space") ? [[s.name, s.kind]] : [])));
  }

  /** Hand over the peers' runtimes. A peer named like a `machines:` entry is refused: a machine is a space or an ssh login, never both. */
  attachRemote(remote: RemoteRuntimes): void {
    const clash = remote.names().filter((n) => this.machines.has(n));
    if (clash.length) throw new Error(`machine ${clash.join(", ")} is both a peer and an entry under machines: in runtimes.yaml; rename one`);
    this.remote = remote;
  }

  /** Hand over what the probes know, so the choices leave out what cannot run (`tierOptions`, `machineTierOptions`). */
  setAvailability(fn: AvailabilityOf): void {
    this.availability = fn;
  }

  /** Whether it can be asked now, as the probes know it; one not probed yet can. */
  usable(name: string): boolean {
    return this.availability === undefined || this.availability("", name).state === "ok";
  }

  /** The gateway's `provider/model` for a tier, when its `tiers:` name one. */
  gatewayTier(tier: ModelTier): string | undefined {
    return this.deps.gateway?.tiers()[tier];
  }

  /** A runtime's configuration, as runtimes.yaml (or the environment) gave it. */
  spec(name: string): RuntimeSpec | undefined {
    return this.specs.get(name);
  }

  /** The ssh logins under `machines:`. */
  machineList(): MachineSpec[] {
    return [...this.machines.values()];
  }

  /** This space's adapter for a runtime on a `machines:` login, made once. */
  machineAdapter(machine: string, runtime: string): RuntimeAdapter {
    const m = this.machines.get(machine);
    if (!m) throw new Error(`unknown machine: ${machine}`);
    const key = `${machine}:${runtime}`;
    const cached = this.machineAdapters.get(key);
    if (cached) return cached;
    const spec = this.specs.get(runtime);
    if (!spec) throw new Error(`unknown runtime: ${runtime}`);
    if (!runsOverSsh(spec)) throw new Error(`runtime ${runtime} (${spec.kind}${spec.kind === "claude-code" ? " through a model gateway" : ""}) cannot run on another machine`);
    const { streamCompletions: _, ...rest } = specOnMachine(spec) as RuntimeSpec & { streamCompletions?: boolean };
    const adapter: RuntimeAdapter = { ...createAdapter({ ...rest, sshHost: m.ssh } as RuntimeSpec, this.deps), machine };
    this.machineAdapters.set(key, adapter);
    return adapter;
  }

  /** `runtime/model` → that runtime and the bare model; `model` → the default runtime. Throws on an unknown runtime. */
  resolve(model: string): { runtime: RuntimeAdapter; model: string } {
    const remote = splitMachine(model);
    if (remote) return this.resolveOn(remote.machine, remote.runtime, remote.model, model);
    const slash = model.indexOf("/");
    if (slash < 0) {
      if (!this.default) throw new Error(`model ${model} names no runtime: write it as ${[...this.byName.keys()].map((n) => `${n}/${model}`).join(" or ")}`);
      return { runtime: this.default, model: this.tierModel(this.default.name, model) };
    }
    const name = model.slice(0, slash);
    const bare = model.slice(slash + 1);
    if (isGatewayRuntime(name)) return this.gatewayModel(name, bare);
    if (!RUNTIME_NAME_PATTERN.test(name) || !bare) throw new Error(`invalid model: ${model}`);
    const runtime = this.byName.get(name);
    if (!runtime) throw new Error(`unknown runtime: ${name}`);
    return { runtime, model: this.tierModel(name, bare) };
  }

  /** A model of the gateway as a conversation picks it: only one that is offered now, and nothing in its place. */
  private gatewayModel(name: string, id: string): { runtime: RuntimeAdapter; model: string } {
    const runtime = this.gatewayRuntime(name);
    const choices = this.gatewayChoices();
    if (name === GATEWAY_RUNTIME && choices?.missing) throw new Error("this conversation runs in Claude Code, which is not on this machine: install it, or start a new conversation");
    const model = choices?.models.find((m) => m.model === id);
    if (!runtime || !model) throw new Error(gatewayModelGone(id));
    if (model.only && model.only !== runtime.kind) throw new Error(gatewayModelElsewhere(id));
    return { runtime, model: id };
  }

  private resolveOn(machine: string, name: string, bare: string, model: string): { runtime: RuntimeAdapter; model: string } {
    if (!MACHINE_NAME_PATTERN.test(machine) || !RUNTIME_NAME_PATTERN.test(name) || !bare) throw new Error(`invalid model: ${model}`);
    if (this.machines.has(machine)) return { runtime: this.machineAdapter(machine, name), model: this.tierModel(name, bare) };
    if (this.remote?.names().includes(machine)) {
      const r = this.remote.adapter(machine, name);
      if ("error" in r) throw new Error(r.error);
      // The peer resolves the tier with its own catalogue.
      return { runtime: r, model: bare };
    }
    throw new Error(`unknown machine: ${machine} (neither a peer nor under machines: in runtimes.yaml)`);
  }

  /**
   * A runtime's tier table now: for one with `gateway: space`, its own `models:` pins over the
   * built-in gateway's `tiers:` (read per call, so a tier saved in Settings applies), over the
   * kind's defaults; else what it was given.
   */
  private tiersOf(name: string): TierModels {
    const spec = this.specs.get(name);
    const base = this.models.get(name) ?? {};
    if (!spec || !("gateway" in spec) || spec.gateway !== "space" || !this.deps.gateway) return base;
    const over = overGatewayTiers(spec.models, this.deps.gateway.tiers());
    const out: TierModels = {};
    for (const tier of MODEL_TIERS) if (over[tier] ?? base[tier]) out[tier] = over[tier] ?? base[tier];
    return out;
  }

  private tierModel(name: string, model: string): string {
    if (!(MODEL_TIERS as readonly string[]).includes(model)) return model;
    const resolved = this.tiersOf(name)[model as ModelTier];
    if (!resolved) throw new Error(`runtime ${name} has no model for tier ${model}`);
    return resolved;
  }

  /**
   * The fallback list for a model as a request names it (docs/model-machines.md#fallback): a bare
   * tier is looked up on the default runtime (`basic` → `codex/basic`). Empty when there is none.
   */
  fallbackFor(model: string): { key: string; entries: string[] } | undefined {
    const key = model.includes("/") || !this.default ? model : `${this.default.name}/${model}`;
    const entries = this.fallback.get(key);
    return entries ? { key, entries } : undefined;
  }

  /** Every fallback list, as runtimes.yaml gives them. */
  fallbacks(): Record<string, string[]> {
    return Object.fromEntries(this.fallback);
  }

  list(): RuntimeView[] {
    return [...this.byName.values()].map((r) => ({ name: r.name, kind: r.kind, backend: r.backend, capabilities: r.capabilities, ...(r.features ? { features: r.features } : {}), default: r === this.default }));
  }

  /** Close every runtime's live chat processes (service shutdown; docs/runtimes.md#live-chat). */
  closeLive(): Promise<void> {
    const closing = [...this.byName.values(), ...this.machineAdapters.values(), ...this.ofGateway.values(), ...this.retired].map((r) => r.closeLive?.());
    return Promise.all(closing).then(() => {});
  }

  /** Choices on other machines: every `machines:` login × runtime that runs over ssh, and what the peers offer. A CLI missing there is left out. */
  machineTierOptions(): MachineTierOption[] {
    const out: MachineTierOption[] = [];
    const push = (machine: string, runtime: string, image: boolean, tiers: TierModels, availability: OptionAvailability = { state: "ok" }) => {
      if (availability.state === "missing") return;
      for (const tier of MODEL_TIERS) {
        const model = tiers[tier];
        if (model) out.push({ value: `${machine}:${runtime}/${tier}`, machine, runtime, tier, model, capabilities: { complete: true, agent: false, chat: false, image }, ...(availability.state === "disabled" ? { unavailable: availability.reason } : {}) });
      }
    };
    for (const m of this.machines.values()) for (const spec of this.specs.values()) if (runsOverSsh(spec)) push(m.name, spec.name, spec.kind === "codex-cli", this.models.get(spec.name) ?? {}, this.availability?.(m.name, spec.name));
    for (const o of this.remote?.offered() ?? []) push(o.machine, o.runtime, o.image, o.tiers, o.availability);
    return out;
  }

  /**
   * Every runtime/tier choice on this space. A runtime whose CLI is missing here is left out and one
   * that is not signed in carries `unavailable`; `all` lists every configured one, for checking a
   * value rather than offering it.
   */
  tierOptions(opts: { all?: boolean } = {}): TierOption[] {
    return this.list().flatMap((runtime) => {
      const a = opts.all ? undefined : this.availability?.("", runtime.name);
      if (a?.state === "missing") return [];
      const unavailable = a?.state === "disabled" ? { unavailable: a.reason } : {};
      return Object.entries(this.tiersOf(runtime.name)).map(([tier, model]) => ({ value: `${runtime.name}/${tier}`, runtime: runtime.name, tier: tier as ModelTier, model: model!, capabilities: runtime.capabilities, ...unavailable }));
    });
  }

  /** One line for the boot log: `claude (claude-code, ssh:box)*, api (anthropic-api, api)`. */
  describe(): string {
    const runtimes = this.list()
      .map((r) => `${r.name} (${r.kind}, ${r.backend})${r.default ? "*" : ""}`)
      .join(", ");
    const machines = this.machineList().map((m) => `${m.name} (ssh:${m.ssh})`);
    const fallback = [...this.fallback].map(([key, list]) => `${key} → ${list.join(", ")}`);
    return [runtimes, ...(machines.length ? [`machines ${machines.join(", ")}`] : []), ...(fallback.length ? [`fallback ${fallback.join("; ")}`] : [])].join(" · ");
  }
}

function createAdapter(spec: RuntimeSpec, deps: RegistryDeps): RuntimeAdapter {
  switch (spec.kind) {
    case "codex-cli":
      return createCodexCli(spec);
    case "claude-code":
      return createClaudeCode(spec, deps.gateway ? { gateway: deps.gateway, settings: deps.claudeSettings } : {});
    case "anthropic-api":
      return createAnthropicApi(spec, deps);
    case "deepseek-harness":
      return createDeepseekHarness(spec);
    case "agy-cli":
      return createAgyCli(spec);
    case "acp":
      return createAcp(spec);
    case "space-harness":
      return createSpaceHarness(spec, deps.gateway ? { gateway: deps.gateway } : {});
  }
}

/** A registry with one local Claude Code runtime; what tests and small tools start from. */
export function claudeOnly(bin: string[] = [], over: { sshHost?: string; chatArgs?: string[] } = {}): RuntimeRegistry {
  return new RuntimeRegistry({ default: "claude", runtimes: [{ name: "claude", kind: "claude-code", bin, chatArgs: over.chatArgs ?? [], ...(over.sshHost ? { sshHost: over.sshHost } : {}) }] });
}
