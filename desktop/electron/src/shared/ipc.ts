/**
 * The contract between the pages and the main process: channel names and the bridges the preload
 * scripts expose, `window.space` (the main window) and `window.capsule` (the capsule). The pages
 * have no Node, no network and no credential; everything that talks to the Space goes through these
 * calls, and the main process checks every argument and who sent it (src/main/ipc.ts, capsule.ts).
 */
import type { AppCommand, AppViewState, Rect } from "./app-view.ts";
import type { AppTile } from "./apps.ts";
import type { CapsuleView, TryView } from "./capsule.ts";
import type { PressMode } from "./key-machine.ts";
import type { TaskView } from "./schedule.ts";
import type { TeamPatch, TeamView } from "./team.ts";
import type { StopTarget } from "./thread.ts";
import type { ClientInfo, ProblemKind, Result, ThreadView, TopicItem } from "./types.ts";

export const IPC = {
  /** invoke → ClientInfo */
  info: "client:info",
  /** main → renderer: ClientInfo changed (language, key, Space); read it again */
  infoChanged: "client:info-changed",
  /** invoke → Result<TopicItem[]>: the unarchived topics, with what each waits on and its first words */
  list: "orders:list",
  /** invoke(topicId) → Result<ThreadView> */
  detail: "orders:detail",
  /** invoke(StopTarget) → Result<true>: 停下 */
  stop: "orders:stop",
  /** invoke(FollowUp) → Result<true>: the composer's words (and picture) into the thing */
  follow: "orders:follow",
  /** invoke(approvalKey, "allow" | "deny", answers?) → Result<true> */
  answer: "orders:answer",
  /** invoke(topicId) → Result<true>: send the topic's order again (再试一次 / 再做一次) */
  resend: "orders:resend",
  /** invoke(topicId) → Result<true>: the page asked the person first, inline */
  remove: "orders:remove",
  /** invoke(orderId) → Result<string>: the order's screenshot as a data: URL */
  image: "orders:image",
  /** main → renderer: something changed on the Space; read again */
  changed: "orders:changed",
  /** main → renderer: go to a page (a hash, see shared/routes.ts) */
  navigate: "app:navigate",
  /** send({ thing?: { id, title } }): the page the window shows (a follow-up goes into that thing) */
  route: "app:route",
  /** send(url): open an http(s) or mailto link in the system browser */
  openExternal: "shell:open-external",
  /** send("minimize" | "maximize" | "close"): the drawn window controls (Windows, Linux) */
  windowControl: "window:control",
  /** send({ text? }): open the capsule's typing box ("点这里打字", a "试着说" row) */
  capsuleOpen: "capsule:open",
  /** send(): 试一下 in Settings: listen once, send nothing */
  capsuleTry: "capsule:try",
  /** send(): the composer's microphone: listen into the thing shown, or finish listening */
  capsuleListen: "capsule:listen",
  /** main → renderer: TryView while a try runs */
  tryView: "capsule:try-view",
  /** send(): the page has drawn its data (used by the screenshot dev mode) */
  rendered: "app:rendered",

  /** invoke → SettingsView */
  settingsGet: "settings:get",
  /** invoke(patch) → Result<SettingsView> */
  settingsSet: "settings:set",
  /** invoke(accelerator) → KeyResult: register the new key (the old one stays on a failure) */
  settingsKey: "settings:key",
  /** invoke(SpaceInput) → Result<SettingsView>: this computer, or an address with a device credential */
  settingsSpace: "settings:space",
  /** invoke → Result<boolean>: asks first in a native dialog */
  settingsReset: "settings:reset",
  /** invoke → StatusView: the key, the hook, the microphone, the Space and its speech service */
  status: "settings:status",
  /** invoke → MicDevice[] | null */
  devices: "settings:devices",
  /** send("accessibility" | "microphone" | "logs" | "console" | "licence" | "store") */
  openPlace: "settings:open",
  /** send(on): the recorder box is focused, so the current key is not taken while a new one is pressed */
  recording: "settings:recording",

  /** invoke → Result<TeamView | null>: the Director's permission and model (null: this Space has no team) */
  team: "team:get",
  /** invoke(TeamPatch) → Result<TeamView> */
  teamSet: "team:set",

  /** invoke → Result<TaskView[]> */
  tasks: "tasks:list",
  /** invoke(id, enabled) → Result<true> */
  taskEnabled: "tasks:enabled",
  /** invoke → Result<AppTile[]> */
  apps: "apps:list",
  /** send(id): open the app in the system browser */
  appOpen: "apps:open",
  /** invoke(id) → Result<AppTile>: show the app in the window's app view (src/main/app-views.ts) */
  appViewOpen: "appview:open",
  /** send(Rect | null): where the app view goes, in the page's CSS pixels; null hides it */
  appViewBounds: "appview:bounds",
  /** send(AppCommand): back, forward, reload, open in the system browser */
  appViewCommand: "appview:command",
  /** send(): the page left the app; hide the view (it stays alive for a quick return) */
  appViewClose: "appview:close",
  /** main → renderer: AppViewState of the view shown */
  appViewState: "appview:state",
} as const;

/** The capsule page's channels (src/main/capsule.ts). */
export const CAPSULE_IPC = {
  /** main → page: CapsuleView */
  view: "capsule:view",
  /** page → main: the page is up; send the current view */
  ready: "capsule:ready",
  /** page → main: one PCM16 frame (Uint8Array, ≤ 3,200 bytes) */
  frame: "capsule:frame",
  /** page → main: the input level, 0…1 (forwarded to 试一下) */
  level: "capsule:level",
  /** page → main: the words to send (typing Enter, review 确认, error 再试一次) */
  submit: "capsule:submit",
  /** page → main: Esc, 取消, close */
  cancel: "capsule:cancel",
  /** page → main: switch to the typing box (after speech failed) */
  typing: "capsule:typing",
  /** page → main: "denied" | "missing" */
  micError: "capsule:mic-error",
  /** page → main: copy these words */
  copy: "capsule:copy",
  /** page → main: (width, height) of the capsule, so the window fits it */
  size: "capsule:size",
  /** main → page: (requestId) list the microphones */
  listDevices: "capsule:list-devices",
  /** page → main: (requestId, MicDevice[] | null) */
  devices: "capsule:devices",
  /** page → main: drawn (the screenshot dev mode) */
  rendered: "capsule:rendered",
} as const;

export type Decision = "allow" | "deny";

/** The composer's message: words into a thing, with a UUID kept for the retry, and maybe one picture. */
export type FollowUp = { topicId: number; text: string; id: string; image?: { mime: "image/png" | "image/jpeg"; data: string } };
export type WindowControl = "minimize" | "maximize" | "close";
export type MicDevice = { deviceId: string; label: string };

export type SettingsView = {
  launchAtLogin: boolean;
  /** Development builds remember the choice without registering anything with the system. */
  launchAtLoginDry: boolean;
  language: "system" | "zh" | "en";
  keepInTray: boolean;
  hotkey: string;
  pressMode: PressMode;
  reviewBeforeSend: boolean;
  microphone: string;
  speechLanguage: "ui" | "zh" | "en" | "ja" | "ko";
  theme: "system" | "light" | "dark";
  space: { kind: "local" } | { kind: "remote"; url: string; hasCredential: boolean };
  /** AI_SPACE_URL names the Space: the Device section shows it and cannot change it. */
  spaceFromEnv?: string;
  /** The system can keep a credential encrypted (`safeStorage`); else a remote Space takes none. */
  canStoreCredential: boolean;
};

export type SettingsPatch = Partial<Pick<SettingsView, "launchAtLogin" | "language" | "keepInTray" | "pressMode" | "reviewBeforeSend" | "microphone" | "speechLanguage" | "theme">>;

export type SpaceInput = { kind: "local" } | { kind: "remote"; url: string; credential?: string; keepCredential?: boolean };

export type KeyResult = { ok: true } | { ok: false; reason: "taken" | "invalid" };

export type HookView =
  | { state: "running" }
  | { state: "off" }
  | { state: "unavailable"; reason: "load-failed" | "permission" | "wayland" | "start-failed"; detail?: string };

export type MicPermission = "granted" | "denied" | "restricted" | "not-determined" | "unknown";

export type StatusView = {
  key: { accelerator: string; label: string; registered: boolean; chosenMode: PressMode; effectiveMode: PressMode; hook: HookView };
  mic: MicPermission;
  speech: { state: "ready" | "unavailable" | "unknown" } | { state: "problem"; problem: ProblemKind };
  space: { state: "ok"; name?: string; version?: string } | { state: "problem"; problem: ProblemKind; message?: string };
  baseUrl: string;
  local: boolean;
};

export type Place = "accessibility" | "microphone" | "logs" | "console" | "licence" | "store";

export interface SpaceBridge {
  info(): Promise<ClientInfo>;
  onInfoChanged(fn: () => void): () => void;
  orders: {
    list(): Promise<Result<TopicItem[]>>;
    detail(topicId: number): Promise<Result<ThreadView>>;
    answer(approvalKey: string, decision: Decision, answers?: Record<string, string[]>): Promise<Result<true>>;
    resend(topicId: number): Promise<Result<true>>;
    remove(topicId: number): Promise<Result<true>>;
    image(orderId: number): Promise<Result<string>>;
    stop(target: StopTarget): Promise<Result<true>>;
    follow(msg: FollowUp): Promise<Result<true>>;
  };
  team: { get(): Promise<Result<TeamView | null>>; set(patch: TeamPatch): Promise<Result<TeamView>> };
  /** Called when the main process learns the Space changed; returns the unsubscribe. */
  onChanged(fn: () => void): () => void;
  onNavigate(fn: (hash: string) => void): () => void;
  reportRoute(r: { thing?: { id: number; title: string } }): void;
  openExternal(url: string): void;
  windowControl(action: WindowControl): void;
  capsule: { open(opts?: { text?: string }): void; try(): void; listen(): void; onTry(fn: (v: TryView) => void): () => void };
  settings: {
    get(): Promise<SettingsView>;
    set(patch: SettingsPatch): Promise<Result<SettingsView>>;
    key(accelerator: string): Promise<KeyResult>;
    space(input: SpaceInput): Promise<Result<SettingsView>>;
    reset(): Promise<Result<boolean>>;
    status(): Promise<StatusView>;
    devices(): Promise<MicDevice[] | null>;
    open(place: Place): void;
    recording(on: boolean): void;
  };
  tasks: { list(): Promise<Result<TaskView[]>>; setEnabled(id: string, enabled: boolean): Promise<Result<true>> };
  apps: { list(): Promise<Result<AppTile[]>>; open(id: string): void };
  /** The app shown inside the window: a view the main process owns, laid over the page's rectangle. */
  appView: {
    open(id: string): Promise<Result<AppTile>>;
    bounds(rect: Rect | null): void;
    command(c: AppCommand): void;
    close(): void;
    onState(fn: (s: AppViewState) => void): () => void;
  };
  rendered(): void;
}

export interface CapsuleBridge {
  onView(fn: (v: CapsuleView) => void): () => void;
  ready(): void;
  frame(data: Uint8Array): void;
  level(value: number): void;
  submit(text: string): void;
  cancel(): void;
  typing(): void;
  micError(kind: "denied" | "missing"): void;
  copy(text: string): void;
  size(width: number, height: number): void;
  onListDevices(fn: (id: number) => void): () => void;
  devices(id: number, list: MicDevice[] | null): void;
  rendered(): void;
}
