/**
 * Quick Order's rules (docs/electron-desktop.md#quick-order): a screenshot taken anywhere, marked
 * up in the editor (its rules: src/shared/shot-editor.ts), then a small box to write an order for
 * the Space's Director with the picture attached, sent to the Space's own capture target
 * `space/order` (docs/orders.md#the-capture-target). The global shortcut's choices, where the box
 * goes, whether the Space takes orders, what each send asks of the Space and what follows a failed
 * try. Pure; the window is src/main/features/quick-order.ts, its page src/renderer/quick-order/.
 */
import { SpaceError } from "../core/check.ts";
import { answerLabel, type CaptureTarget, capturePath, kept, nextRoute, ORDERS_TARGET, type Route, takesImage, textTargets } from "./dictation.ts";
import type { Platform } from "./platform.ts";
import type { Result } from "./ipc.ts";

/** About 420 wide; its height follows its content (the picture or not, the notice lines). */
export const QUICK_ORDER = { width: 420, minHeight: 80, maxHeight: 520 } as const;

/** The longest order, as the text route takes it (docs/events.md#capture). */
export const MAX_ORDER = 20_000;

/** How long the box stays once the order was kept, before it hides by itself. */
export const KEPT_MS = 2500;

/**
 * The shortcut's choices: Off, ⇧⌘A (the default), ⌃⌘A, ⇧⌘2; Ctrl+Shift, Ctrl+Alt and Ctrl+Shift
 * elsewhere. None is one of Quick Chat's (src/shared/quick-chat.ts) or the menus' (src/shared/menu.ts).
 */
export const ORDER_SHORTCUTS = ["off", "mod-shift-a", "ctrl-mod-a", "mod-shift-2"] as const;
export type OrderShortcutId = (typeof ORDER_SHORTCUTS)[number];
export const DEFAULT_ORDER_SHORTCUT: OrderShortcutId = "mod-shift-a";

/** Electron's accelerator for a choice; null for Off. */
export function orderAccelerator(id: OrderShortcutId, platform: Platform): string | null {
  const mac = platform === "darwin";
  switch (id) {
    case "off":
      return null;
    case "mod-shift-a":
      return mac ? "Command+Shift+A" : "Control+Shift+A";
    case "ctrl-mod-a":
      return mac ? "Control+Command+A" : "Control+Alt+A";
    case "mod-shift-2":
      return mac ? "Command+Shift+2" : "Control+Shift+2";
  }
}

/** A choice as Settings and the tray show it ("⇧⌘ A", "Ctrl+Shift+A"); "" for Off. */
export function orderShortcutText(id: OrderShortcutId, platform: Platform): string {
  const mac = platform === "darwin";
  switch (id) {
    case "off":
      return "";
    case "mod-shift-a":
      return mac ? "⇧⌘ A" : "Ctrl+Shift+A";
    case "ctrl-mod-a":
      return mac ? "⌃⌘ A" : "Ctrl+Alt+A";
    case "mod-shift-2":
      return mac ? "⇧⌘ 2" : "Ctrl+Shift+2";
  }
}

/** What Quick Order keeps in its settings (`features["quick-order"]`): the shortcut. */
export type QuickOrderSettings = { shortcut: OrderShortcutId };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function parseQuickOrderSettings(v: unknown): QuickOrderSettings {
  const o = isObj(v) ? v : {};
  return { shortcut: (ORDER_SHORTCUTS as readonly string[]).includes(o.shortcut as string) ? (o.shortcut as OrderShortcutId) : DEFAULT_ORDER_SHORTCUT };
}

export type Rect = { x: number; y: number; width: number; height: number };

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
export const clampOrderHeight = (h: number) => clamp(Math.ceil(Number.isFinite(h) ? h : QUICK_ORDER.minHeight), QUICK_ORDER.minHeight, QUICK_ORDER.maxHeight);

/**
 * Where the box opens (screen coordinates, top-left origin): as Quick Chat without an anchor, in the
 * upper middle of the work area under the pointer, its top 12 % down; it grows downward from there.
 * Always on the work area, 8 px in.
 */
export function placeQuickOrder(o: { work: Rect; height: number }): Rect {
  const { work } = o;
  const w = QUICK_ORDER.width;
  const h = clampOrderHeight(o.height);
  const x = clamp(work.x + (work.width - w) / 2, work.x + 8, work.x + work.width - w - 8);
  const y = clamp(work.y + work.height * 0.12, work.y + 8, work.y + work.height - h - 8);
  return { x: Math.round(x), y: Math.round(y), width: w, height: h };
}

/** The box at a new height: its top stays, kept above the bottom of the work area. */
export function fitQuickOrder(current: Rect, height: number, work: Rect): Rect {
  const h = clampOrderHeight(height);
  const y = Math.min(current.y, work.y + work.height - h - 8);
  return { x: current.x, y: Math.round(Math.max(y, work.y + 8)), width: QUICK_ORDER.width, height: h };
}

// ---------------------------------------------------------------- the Space

/** Whether the box can send: the Space on show, connected, and offering `space/order`. */
export type OrderStatus = "checking" | "ready" | "no-space" | "signin" | "offline" | "no-orders";

/** The Space's own Orders target in `GET /api/capture`'s answer, if it offers one. */
export const ordersTarget = (body: unknown): CaptureTarget | undefined => textTargets(body).find((t) => t.id === ORDERS_TARGET);

/** The box's status before asking the Space, from the client's state of it (`monitor.status.kind`); `checking` means ask. */
export function statusOf(space: { status: string } | undefined): OrderStatus {
  if (!space) return "no-space";
  if (space.status === "signin") return "signin";
  if (space.status !== "ready") return "offline";
  return "checking";
}

/** The status after `GET /api/capture` failed. */
export const statusOfFailure = (e: unknown): OrderStatus => (e instanceof SpaceError && e.kind === "signin" ? "signin" : "offline");

// ---------------------------------------------------------------- the request

export type OrderFile = { field: "file"; name: "screen.jpg"; type: "image/jpeg"; data: Uint8Array };

/** One request to the Space: the picture with the words (multipart), or the words alone (JSON). */
export type OrderRequest = { route: "image"; path: string; fields: { id: string; text: string; via: "screenshot" }; file: OrderFile } | { route: "text"; path: string; body: { text: string; via: "type"; id: string } };

/** The words as sent: trimmed, at most `MAX_ORDER` characters. */
export const orderText = (text: string) => text.trim().slice(0, MAX_ORDER);

/** Send is offered: the Space takes orders, nothing is on its way, and there are words (Orders refuses a picture alone). */
export const canSend = (o: { status: OrderStatus; phase: OrderPhase; text: string }) => o.status === "ready" && o.phase !== "sending" && o.phase !== "kept" && orderText(o.text).length > 0;

/** The first route: with the picture when there is one and the target takes pictures, else the words. */
export const firstRoute = (target: CaptureTarget, picture: boolean): Route => (picture && takesImage(target) ? "image" : "text");

/** The request for a route; null without words. `id` is made when the box opens and is the same on every try. */
export function orderRequest(route: Route, o: { text: string; picture: Uint8Array | null; id: string; target?: string }): OrderRequest | null {
  const text = orderText(o.text);
  if (!text) return null;
  const target = o.target ?? ORDERS_TARGET;
  if (route === "image" && o.picture) return { route: "image", path: capturePath("image", target), fields: { id: o.id, text, via: "screenshot" }, file: { field: "file", name: "screen.jpg", type: "image/jpeg", data: o.picture } };
  return { route: "text", path: capturePath("text", target), body: { text, via: "type", id: o.id } };
}

export type OrderPhase = "idle" | "sending" | "kept" | "failed";

/** How a send ended: kept (with the answer's label and link), or the reason it was not. */
export type OrderResult = { ok: true; route: Route; label?: string; url?: string } | { ok: false; reason: string };

export type OrderDeps = {
  postJson(path: string, body: unknown): Promise<unknown>;
  postForm(path: string, fields: Record<string, string>, file: OrderFile): Promise<unknown>;
  /** The words for an answer that says it did not keep it. */
  refused: string;
  log?(line: string): void;
};

const failureOf = (e: unknown) => (e instanceof SpaceError ? { network: e.kind === "network", status: e.status, message: e.message } : { network: false, status: 0, message: e instanceof Error ? e.message : String(e) });

/**
 * Sends the order: the picture route first when there is a picture, and what follows a failed try is
 * the spoken note's (src/shared/dictation.ts `nextRoute`): a picture refused (400, 404, 413) → the
 * words once through the text route with the same id; a network error → the same route once more.
 */
export async function sendOrder(d: OrderDeps, o: { text: string; picture: Uint8Array | null; id: string; target: CaptureTarget }): Promise<OrderResult> {
  let rt = firstRoute(o.target, !!o.picture);
  let retried = false;
  let reason = "";
  for (let tries = 0; tries < 4; tries++) {
    const req = orderRequest(rt, { text: o.text, picture: o.picture, id: o.id, target: o.target.id });
    if (!req) return { ok: false, reason: "no words" };
    try {
      const answer = req.route === "image" ? await d.postForm(req.path, req.fields, req.file) : await d.postJson(req.path, req.body);
      if (!kept(answer)) return { ok: false, reason: d.refused };
      const label = answerLabel(answer);
      const url = isObj(answer) && typeof answer.url === "string" && answer.url.trim() ? answer.url.trim() : undefined;
      return { ok: true, route: req.route, ...(label ? { label } : {}), ...(url ? { url } : {}) };
    } catch (e) {
      const f = failureOf(e);
      reason = f.message;
      const next = nextRoute(f, rt, retried);
      d.log?.(`quick order: ${rt}: ${f.message}${next ? `; next ${next}` : ""}`);
      if (!next) break;
      if (next === rt) retried = true;
      rt = next;
    }
  }
  return { ok: false, reason: reason.trim().replace(/[.。]+$/, "") || "failed" };
}

// ---------------------------------------------------------------- the page

/** The picture as the page shows it. */
export type OrderPicture = { src: string; width: number; height: number };

/** What the box draws (main → page); every change sends it whole. */
export type QuickOrderView = {
  /** A new box (new id, empty field); the same number keeps the words (a screenshot taken again). */
  session: number;
  /** Changes when the field should take the keyboard again. */
  focus: number;
  lang: "en" | "zh";
  dark: boolean;
  platform: Platform;
  /** The Space's name, when there is one. */
  space?: string;
  status: OrderStatus;
  picture?: OrderPicture;
  /** macOS: no screenshot, Screen Recording is not allowed. */
  screenDenied?: boolean;
  /** The screenshot could not be taken (another reason). */
  shotFailed?: boolean;
  /** The picture came from the editor, which still holds its marks: Edit is offered beside ×. */
  editable?: boolean;
  phase: OrderPhase;
  /** Kept: the answer's label; and whether it has a page to open. */
  label?: string;
  canOpen?: boolean;
  /** Failed: why, in one line. */
  error?: string;
  /** A developer screenshot: the words to show in the field. */
  draft?: string;
};

/** `window.quickOrder`, the box's bridge (src/preload/quick-order.ts). */
export type QuickOrderBridge = {
  onView(fn: (v: QuickOrderView) => void): void;
  /** The height the page needs (CSS px); the window follows it, its top staying. */
  resize(height: number): void;
  send(text: string): void;
  removePicture(): void;
  /** The editor again, its marks kept; Send to Orders there replaces the picture, the words kept. */
  edit(): void;
  /** Esc or the close button: the box hides, the picture and the words dropped. */
  close(): void;
  /** Kept: the order's page in the main window. */
  open(): void;
  /** macOS: System Settings at Screen Recording. */
  screenSettings(): void;
  /** No Space, or one to sign in to: the main window. */
  showMain(): void;
};

/** The bridge's channels (ipcMain side: src/main/features/quick-order.ts). */
export const QO = {
  view: "quick-order:view",
  resize: "quick-order:resize",
  send: "quick-order:send",
  remove: "quick-order:remove",
  edit: "quick-order:edit",
  close: "quick-order:close",
  open: "quick-order:open",
  screen: "quick-order:screen",
  showMain: "quick-order:show-main",
} as const;

/** What Settings and the tray read of Quick Order (`state.features["quick-order"]`). */
export type QuickOrderState = { shortcut: OrderShortcutId; accelerator: string | null; registered: boolean; taken: boolean; wayland: boolean };

declare module "./ipc.ts" {
  interface Invokes {
    /** Settings › Quick Order: the global shortcut. */
    "quickOrder.setShortcut": (id: OrderShortcutId) => Result<true>;
    "quickOrder.open": () => void;
  }
}
