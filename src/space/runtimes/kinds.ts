import { ANTHROPIC_VENDOR } from "./anthropic-api.ts";
import { CODEX_VENDOR } from "./codex-cli.ts";
import { DEEPSEEK_VENDOR } from "./deepseek-harness.ts";
import type { RuntimeKind } from "./types.ts";

/**
 * What ai-space knows about each runtime kind, in one place (docs/runtimes.md#adding-a-kind): the modules
 * that only use runtimes ask this table instead of comparing kind strings. Only what follows from the
 * kind alone is here; a condition that also depends on a runtime's configuration (`gateway:`,
 * `provider:`), its model or its capabilities stays with its caller. The chat route's four chat features
 * are `chatFeatures` in types.ts, which the panel imports too; this table imports the adapters' vendor
 * names, so it is server-only.
 */
export type KindTraits = {
  /** The agent CLI the kind runs: its command name, and the token-free command that says whether it is signed in (null: read another way). Null for a kind that is no CLI. */
  cli: {
    bin: string;
    statusArgs: readonly string[] | null;
    /** The command that signs in without a terminal (login.ts): for a person at this machine, and for one elsewhere. Absent for a CLI that has none. */
    loginArgs?: { here: readonly string[]; elsewhere: readonly string[] };
    /** The vendor's own installer, for a person's home (install.ts). Absent for a CLI that is not installed from here. */
    installer?: { sh: string; shell: "sh" | "bash"; ps1: string };
  } | null;
  /** The vendor whose list price prices a chat turn by its model name when the runtime reports no cost (the Develop page's ledger); null when none does. */
  priceVendor: string | null;
  /** Whether a chat turn may carry images: on every turn, only on an interactive (live) one, or never. */
  chatImages: "always" | "interactive" | "never";
  /** The refusal when a turn's images are not taken, when it says more than the generic one. */
  chatImagesRefusal: string | null;
  /** Whether a chat turn may resume a conversation at an earlier message (`resumeAt`): always, only on an interactive turn, or never. */
  resumeAt: "always" | "interactive" | "never";
  /** How the Develop page's rewind names a turn to go back to: Claude Code's transcript lines, Codex's turn ids; null when it cannot. */
  rewind: "claude-lines" | "codex-turns" | null;
  /** Whether an answer may ask for the `full` completion mode. */
  fullCompletion: boolean;
  /** Whether an answer may name a Codex `serviceTier`. */
  serviceTier: boolean;
  /** Which tools an answer may ask for: any, WebSearch/WebFetch only, or none. */
  completionTools: "any" | "web" | "none";
  /** Whether an answer may carry files. */
  completionFiles: boolean;
  /** Whether an agent's manifest tool list (Claude Code's syntax) is passed to its chat turns as allowed tools. */
  manifestTools: boolean;
  /** The tool a conversation's turn writes its list of steps with, where ai-space turns one on and the prompt says when to use it (docs/runtimes.md#the-list-of-steps); null for a kind left as it is. */
  stepTool: "TodoWrite" | "update_plan" | null;
  /** Whether a runtime of this kind may run on a `machines:` ssh login (docs/model-machines.md); its configuration may still rule it out. */
  overSsh: boolean;
  /** Whether its tiers are offered as the workspace's default model (Settings → model preference). */
  defaultModelChoice: boolean;
};

export const KIND_TRAITS = {
  "claude-code": {
    cli: { bin: "claude", statusArgs: ["auth", "status"], loginArgs: { here: ["auth", "login"], elsewhere: ["auth", "login"] }, installer: { sh: "https://claude.ai/install.sh", shell: "bash", ps1: "https://claude.ai/install.ps1" } },
    priceVendor: ANTHROPIC_VENDOR,
    chatImages: "always",
    chatImagesRefusal: null,
    resumeAt: "always",
    rewind: "claude-lines",
    fullCompletion: true,
    serviceTier: false,
    completionTools: "any",
    completionFiles: true,
    manifestTools: true,
    stepTool: "TodoWrite",
    overSsh: true,
    defaultModelChoice: true,
  },
  "codex-cli": {
    cli: { bin: "codex", statusArgs: ["login", "status"], loginArgs: { here: ["login"], elsewhere: ["login", "--device-auth"] }, installer: { sh: "https://chatgpt.com/codex/install.sh", shell: "sh", ps1: "https://chatgpt.com/codex/install.ps1" } },
    priceVendor: CODEX_VENDOR,
    chatImages: "always",
    chatImagesRefusal: null,
    resumeAt: "interactive",
    rewind: "codex-turns",
    fullCompletion: true,
    serviceTier: true,
    completionTools: "web",
    completionFiles: true,
    manifestTools: false,
    stepTool: "update_plan",
    overSsh: true,
    defaultModelChoice: true,
  },
  "deepseek-harness": {
    // Signed in when its home holds a key or the account's credentials (model/health.ts), not by a command.
    cli: { bin: "dsh", statusArgs: null },
    priceVendor: DEEPSEEK_VENDOR,
    chatImages: "interactive",
    chatImagesRefusal: "DeepSeek Harness needs an interactive turn for chat images",
    resumeAt: "never",
    rewind: null,
    fullCompletion: false,
    serviceTier: false,
    completionTools: "web",
    completionFiles: false,
    manifestTools: false,
    stepTool: null,
    overSsh: true,
    defaultModelChoice: false,
  },
  "agy-cli": {
    cli: { bin: "agy", statusArgs: ["models"] },
    priceVendor: null,
    chatImages: "interactive",
    chatImagesRefusal: null,
    resumeAt: "never",
    rewind: null,
    // It answers no requests (capabilities.complete is false), so the answer traits are never asked.
    fullCompletion: false,
    serviceTier: false,
    completionTools: "any",
    completionFiles: true,
    manifestTools: false,
    stepTool: null,
    overSsh: false,
    defaultModelChoice: false,
  },
  "anthropic-api": {
    cli: null,
    // It does not chat; its answers are priced by the adapter itself (apiCost).
    priceVendor: null,
    chatImages: "never",
    chatImagesRefusal: null,
    resumeAt: "never",
    rewind: null,
    fullCompletion: false,
    serviceTier: false,
    completionTools: "none",
    completionFiles: true,
    manifestTools: false,
    stepTool: null,
    overSsh: false,
    defaultModelChoice: false,
  },
  acp: {
    // One CLI per runtime, named in runtimes.yaml: there is none to look for by the kind.
    cli: null,
    priceVendor: null,
    chatImages: "interactive",
    chatImagesRefusal: null,
    resumeAt: "never",
    rewind: null,
    // It answers no requests (capabilities.complete is false), so the answer traits are never asked.
    fullCompletion: false,
    serviceTier: false,
    completionTools: "none",
    completionFiles: false,
    manifestTools: false,
    stepTool: null,
    overSsh: false,
    defaultModelChoice: false,
  },
  "space-harness": {
    // Not a CLI to look for: it is this installation's own command, there whenever ai-space is.
    cli: null,
    // The gateway's trace says what a turn cost.
    priceVendor: null,
    chatImages: "always",
    chatImagesRefusal: null,
    resumeAt: "always",
    // Its session's lines are read as Claude Code's (harness-transcript.ts).
    rewind: "claude-lines",
    // It answers no requests (capabilities.complete is false): an app's plain answers go to the gateway itself.
    fullCompletion: false,
    serviceTier: false,
    completionTools: "none",
    completionFiles: false,
    manifestTools: true,
    stepTool: "TodoWrite",
    overSsh: false,
    defaultModelChoice: false,
  },
} as const satisfies Record<RuntimeKind, KindTraits>;

/** The agent CLIs in the order the inventory and the status table list them. */
export const CLI_KINDS = ["claude-code", "codex-cli", "deepseek-harness", "agy-cli"] as const satisfies readonly RuntimeKind[];

/** A kind's traits from a kind string as stored or received; undefined for one this space does not know. */
export function kindTraits(kind: string | undefined): KindTraits | undefined {
  return kind !== undefined && Object.hasOwn(KIND_TRAITS, kind) ? KIND_TRAITS[kind as RuntimeKind] : undefined;
}
