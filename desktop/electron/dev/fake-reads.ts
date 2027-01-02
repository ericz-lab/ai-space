/**
 * What the shell's pages read once each and the fake Space keeps no state for (dev/fake-space.ts):
 * the sections of Settings, Remote Desktop, Shortcuts, the models. Each in the shape its page has a
 * type for, so a page that asks for more stops the type check here, not a picture.
 */
import type { CliInfo, GatewayInfo, GatewaySpeechInfo, MachineCell, MachineInventory, ModelChoice, ServiceInfo, SpeechStatus } from "../../../src/web/api.ts";
import type { View as FeedbackView } from "../../../src/web/FeedbackSettings.tsx";
import type { ScopeView } from "../../../src/web/MemorySettings.tsx";
import type { NotifyApp } from "../../../src/web/NotifySettings.tsx";
import type { DeskStatus } from "../../../src/web/remote-desktop/desktop-rules.ts";
import { DEFAULT_POLICY, type PermissionsView } from "../../../src/space/permissions/types.ts";

const SPACE = { kind: "space", ref: "" } as const;
const options: ModelChoice[] = [
  { value: "claude:advanced", runtime: "claude", tier: "advanced", model: "claude-fake" },
  { value: "claude:basic", runtime: "claude", tier: "basic", model: "claude-fake-small" },
];
const cli: CliInfo = { cli: "claude", kind: "claude-code", installed: true, signedIn: true, version: "2.0.0", configured: true, runtimes: ["claude"] };
const machine: MachineCell = { machine: "", runtime: "claude", kind: "claude-code", reachable: true, installed: true, signedIn: true } as MachineCell;

const permissions: PermissionsView = { ok: true, space: { ...DEFAULT_POLICY, from: { level: SPACE, children: SPACE, apps: SPACE, machines: SPACE } }, exceptions: [], choices: [], machines: [] };
const inventory: { machines: MachineInventory[] } = { machines: [{ machine: "", via: "local", reachable: true, clis: [cli] }] };
const gateway: GatewayInfo = { file: "gateway.yaml", exists: false, answers: false, providers: [], groups: {}, tiers: {}, models: [], imageModels: [], textModels: [], asrModels: [], ttsModels: [], presets: [], runtimes: [], offer: { claude: false } };
const gatewaySpeech: GatewaySpeechInfo = { file: "providers.yaml", exists: false, source: "builtin", custom: [], order: { asr: [], tts: [], live: [] }, providers: [] };
const feedback: FeedbackView = {
  settings: { enabled: true, appsDefault: true, apps: {}, mode: "later", machine: "", model: "claude:advanced", effort: "high", errors: false } as FeedbackView["settings"],
  apps: [],
  machines: [{ value: "", label: "Studio" }],
  models: options,
  counts: { later: 0, queued: 0, fixing: 0, review: 0, failed: 0, skipped: 0, recorded: 0, accepted: 0, dropped: 0, done: 0 },
  shortcut: "",
};
/** One provider for all three, so a page offers its microphone. */
const speech: SpeechStatus = { configured: true, source: "file", warnings: [], default: { asr: "studio", tts: "studio", live: "studio" }, fallback: {}, providers: [], usage24h: { calls: 0, errors: 0, audioSeconds: 0, chars: 0, costUsd: 0 } };
const desktop: DeskStatus = { enabled: false, modes: [], missing: [], viewOnly: false, passphrase: false, machines: [{ name: "Studio", enabled: false, health: "ok" }] } as DeskStatus;
const scopes: ScopeView[] = [{ scope: "shared", dir: "memory", files: 0, agents: [] }];
const quiet: NotifyApp[] = ["notes", "ledger"].map((app) => ({ app, mode: "all", count: 1, lastAt: null }));
const services: ServiceInfo[] = [];

/** `GET <path>` → what it answers beside `ok`. */
export const READS: ReadonlyMap<string, object> = new Map(
  Object.entries({
    "/api/permissions": permissions,
    "/api/permissions/microphone": { apps: [] },
    "/api/permissions/talks": { apps: [] },
    "/api/model/preferences": { defaultModel: null, appDefault: "claude:advanced", baseDefault: "claude:advanced", options },
    "/api/model/inventory": inventory,
    "/api/model/apps": { apps: [], options },
    "/api/model/status": { machines: [machine], servesPeers: [], fallback: {} },
    "/api/model/gateway": gateway,
    "/api/model/gateway/speech": gatewaySpeech,
    "/api/panel/feedback/settings": feedback,
    "/api/panel/feedback": { items: [], counts: {} },
    "/api/panel/package-catalogue": { spaceId: "fake-space", apps: [], remotes: [] },
    "/api/panel/connections": { connections: [] },
    "/api/panel/packages": { operations: [] },
    "/api/inbox/apps": { apps: quiet },
    "/api/memory": { scopes },
    "/api/memory/shared": { dir: "memory", index: "", limits: { indexLines: 200, indexChars: 25_000, fileBytes: 32_768 }, files: [] },
    "/api/services": { services, peers: [] },
    "/api/backups": { enabled: false, backups: [] },
    "/api/space/uptime": { uptime: { currentMs: 3_600_000, totalMs: 86_400_000, firstStartedAt: "2026-01-01T00:00:00.000Z" } },
    "/api/mesh": { available: false, nodes: [] },
    "/api/speech": speech,
    "/api/desktop": desktop,
    "/api/shortcuts/actions": { actions: [] },
    "/api/assistant/options": { choice: null },
    "/api/develop/projects": { projects: [] },
    "/api/sessions/search": { hits: [] },
  }),
);
