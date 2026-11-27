/**
 * The one contract between the renderer and the main process: channel names and the bridge the
 * preload script exposes as `window.space`. The renderer has no Node, no network and no
 * credential; everything that talks to the Space goes through these calls, and the main process
 * checks every argument (src/main/ipc.ts).
 */
import type { ClientInfo, Result, TopicDetail, TopicItem } from "./types.ts";

export const IPC = {
  /** invoke → ClientInfo */
  info: "client:info",
  /** invoke({ said? }) → Result<TopicItem[]>: the unarchived topics, with what each waits on */
  list: "orders:list",
  /** invoke(topicId) → Result<TopicDetail> */
  detail: "orders:detail",
  /** invoke(approvalKey, "allow" | "deny", answers?) → Result<true> */
  answer: "orders:answer",
  /** invoke(topicId) → Result<true>: send the topic's order again (再试一次 / 再做一次) */
  resend: "orders:resend",
  /** invoke(topicId, title) → Result<boolean>: asks the person first (a native dialog); false when they said no */
  remove: "orders:remove",
  /** invoke(orderId) → Result<string>: the order's screenshot as a data: URL */
  image: "orders:image",
  /** main → renderer: something changed on the Space; read again */
  changed: "orders:changed",
  /** main → renderer: go to a page (a hash, see shared/routes.ts) */
  navigate: "app:navigate",
  /** send(url): open an http(s) or mailto link in the system browser */
  openExternal: "shell:open-external",
  /** send("minimize" | "maximize" | "close"): the drawn window controls (Windows, Linux) */
  windowControl: "window:control",
  /** send({ text? }): open the capsule to type or speak. Phase 2 builds the capsule; phase 1 ignores it. */
  capsuleOpen: "capsule:open",
  /** send(): the page has drawn its data (used by the screenshot dev mode) */
  rendered: "app:rendered",
} as const;

export type Decision = "allow" | "deny";
export type WindowControl = "minimize" | "maximize" | "close";

export interface SpaceBridge {
  info(): Promise<ClientInfo>;
  orders: {
    list(opts?: { said?: boolean }): Promise<Result<TopicItem[]>>;
    detail(topicId: number): Promise<Result<TopicDetail>>;
    answer(approvalKey: string, decision: Decision, answers?: Record<string, string[]>): Promise<Result<true>>;
    resend(topicId: number): Promise<Result<true>>;
    /** `title` only names the thing in the confirmation dialog. */
    remove(topicId: number, title: string): Promise<Result<boolean>>;
    image(orderId: number): Promise<Result<string>>;
  };
  /** Called when the main process learns the Space changed; returns the unsubscribe. */
  onChanged(fn: () => void): () => void;
  onNavigate(fn: (hash: string) => void): () => void;
  openExternal(url: string): void;
  windowControl(action: WindowControl): void;
  capsule: { open(opts?: { text?: string }): void };
  rendered(): void;
}
