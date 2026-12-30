import type { AcpModes } from "./types.ts";

/**
 * Agents whose ACP command and modes their own documentation states (docs/runtimes.md#acp-presets has
 * the pages, read 2026-12-29). A preset only fills in what runtimes.yaml leaves out. `modes` holds what
 * was confirmed and nothing else: an agent whose documentation does not say that it asks before it acts
 * has no `ask`, and its ask-first turns are refused until the owner says how it asks.
 */
export type AcpPreset = { title: string; bin: string; args: string[]; modes: AcpModes };

export const ACP_PRESETS: Record<string, AcpPreset> = {
  "gemini-cli": { title: "Gemini CLI", bin: "gemini", args: ["--acp"], modes: { ask: "default", edit: "autoEdit", plan: "plan", full: "yolo" } },
  "qwen-code": { title: "Qwen Code", bin: "qwen", args: ["--acp"], modes: { ask: "default", edit: "auto-edit", plan: "plan", full: "yolo" } },
  // Its own default is `auto`, which asks nothing; `smart_approve` decides by risk, which is not "edit files".
  goose: { title: "Goose", bin: "goose", args: ["acp"], modes: { ask: "approve", full: "auto" } },
  // Allows everything unless its own configuration says ask; its modes are agents (build, plan), not permission levels.
  opencode: { title: "OpenCode", bin: "opencode", args: ["acp"], modes: {} },
  "copilot-cli": { title: "GitHub Copilot CLI", bin: "copilot", args: ["--acp", "--stdio"], modes: {} },
  "kiro-cli": { title: "Kiro CLI", bin: "kiro-cli", args: ["acp"], modes: {} },
};
