/**
 * Quick Chat's rules (docs/electron-desktop.md#quick-chat): the global shortcut's choices, where the window goes and how it grows,
 * what it remembers, and what a caller may ask of it (`quickChat.open`). Pure; the window is
 * src/main/features/quick-chat.ts, its page src/renderer/quick-chat/.
 */
import type { Platform } from "./platform.ts";
import type { Result } from "./ipc.ts";

/** 380 wide; only the header and the field while empty, growing upward with the replies to 420. */
export const QUICK_CHAT = { width: 380, minHeight: 96, maxHeight: 420 } as const;

/** The same cap as an `aispace://chat` link's text (core's `parseDeepLink`, the panel's `MAX_DRAFT`). */
export const MAX_DRAFT = 20_000;
/** As the panel's chat takes them (src/space/agents/images.ts). */
export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** The shortcut's choices: Off, ⌥Space (the default), ⌃⌥Space, ⇧⌘Space; Alt and Ctrl elsewhere. */
export const SHORTCUTS = ["off", "alt-space", "ctrl-alt-space", "mod-shift-space"] as const;
export type ShortcutId = (typeof SHORTCUTS)[number];
export const DEFAULT_SHORTCUT: ShortcutId = "alt-space";

/** Electron's accelerator for a choice; null for Off. */
export function shortcutAccelerator(id: ShortcutId, platform: Platform): string | null {
  const mac = platform === "darwin";
  switch (id) {
    case "off":
      return null;
    case "alt-space":
      return mac ? "Option+Space" : "Alt+Space";
    case "ctrl-alt-space":
      return mac ? "Control+Option+Space" : "Control+Alt+Space";
    case "mod-shift-space":
      return mac ? "Command+Shift+Space" : "Control+Shift+Space";
  }
}

/** A choice as Settings and the tray show it ("⌥ Space", "Ctrl+Alt+Space"); "" for Off. */
export function shortcutText(id: ShortcutId, platform: Platform): string {
  const mac = platform === "darwin";
  switch (id) {
    case "off":
      return "";
    case "alt-space":
      return mac ? "⌥ Space" : "Alt+Space";
    case "ctrl-alt-space":
      return mac ? "⌃⌥ Space" : "Ctrl+Alt+Space";
    case "mod-shift-space":
      return mac ? "⇧⌘ Space" : "Ctrl+Shift+Space";
  }
}

/** What Quick Chat keeps in its settings (`features["quick-chat"]`): the shortcut, the last agent of each Space. */
export type QuickChatSettings = { shortcut: ShortcutId; lastAgent: Record<string, string> };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const AGENT_ID = /^[A-Za-z0-9@._:/-]{1,200}$/;

export function parseQuickChatSettings(v: unknown): QuickChatSettings {
  const o = isObj(v) ? v : {};
  const shortcut = (SHORTCUTS as readonly string[]).includes(o.shortcut as string) ? (o.shortcut as ShortcutId) : DEFAULT_SHORTCUT;
  const lastAgent: Record<string, string> = {};
  if (isObj(o.lastAgent)) for (const [k, a] of Object.entries(o.lastAgent)) if (/^[A-Za-z0-9-]{1,64}$/.test(k) && typeof a === "string" && AGENT_ID.test(a)) lastAgent[k.toLowerCase()] = a;
  return { shortcut, lastAgent };
}

export const isAgentId = (v: unknown): v is string => typeof v === "string" && AGENT_ID.test(v);

export type Rect = { x: number; y: number; width: number; height: number };

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
export const clampHeight = (h: number) => clamp(Math.ceil(Number.isFinite(h) ? h : QUICK_CHAT.minHeight), QUICK_CHAT.minHeight, QUICK_CHAT.maxHeight);

/**
 * Where the window opens, in screen coordinates (top-left origin): beside `anchor` (the floating
 * ball), on its left when there is room, its bottom a little under the anchor's middle so it grows up
 * past it; without one (the shortcut, the tray, a link) in the upper middle of the work area, its
 * bottom where the tallest window would end. Always on the work area, 8 px in.
 */
export function placeQuickChat(o: { work: Rect; height: number; anchor?: Rect }): Rect {
  const { work, anchor } = o;
  const w = QUICK_CHAT.width;
  const h = clampHeight(o.height);
  let x: number;
  let bottom: number;
  if (anchor) {
    const gap = 12;
    const left = anchor.x - gap - w;
    x = left >= work.x ? left : anchor.x + anchor.width + gap;
    bottom = anchor.y + anchor.height / 2 + 48;
  } else {
    x = work.x + (work.width - w) / 2;
    bottom = work.y + work.height * 0.12 + QUICK_CHAT.maxHeight;
  }
  x = clamp(x, work.x + 8, work.x + work.width - w - 8);
  const y = clamp(bottom - h, work.y + 8, work.y + work.height - h - 8);
  return { x: Math.round(x), y: Math.round(y), width: w, height: h };
}

/** The window at a new height: its bottom edge stays, it grows up, kept under the top of the work area. */
export function fitQuickChat(current: Rect, height: number, work: Rect): Rect {
  const h = clampHeight(height);
  const bottom = current.y + current.height;
  const y = Math.max(bottom - h, work.y + 8);
  return { x: current.x, y: Math.round(y), width: QUICK_CHAT.width, height: h };
}

/** A picture handed to Quick Chat: its bytes (base64), or a file of this computer the main process reads. */
export type QuickImage = { name: string; mediaType: string; data: string };
export type QuickImageInput = QuickImage | { path: string };

/**
 * What `ctx.commands.run("quickChat.open", …)` takes, from the tray, a link, the floating ball or the
 * desk pet: the Space (the one on show without it), the agent (`<app>/<agent>` or its id), text put
 * in the field unsent, pictures attached, and the screen rect to open beside.
 */
export type QuickChatOpen = { spaceId?: string; agent?: string; text?: string; images?: QuickImageInput[]; anchor?: Rect };

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The open request with everything checked; what does not pass is left out, never thrown. */
export function parseOpen(v: unknown): QuickChatOpen {
  const o = isObj(v) ? v : {};
  const out: QuickChatOpen = {};
  if (typeof o.spaceId === "string" && /^[A-Za-z0-9-]{1,64}$/.test(o.spaceId)) out.spaceId = o.spaceId;
  if (isAgentId(o.agent)) out.agent = o.agent;
  if (typeof o.text === "string" && o.text.length) out.text = o.text.slice(0, MAX_DRAFT);
  if (Array.isArray(o.images)) {
    const images: QuickImageInput[] = [];
    for (const i of o.images.slice(0, MAX_IMAGES)) {
      if (!isObj(i)) continue;
      if (typeof i.path === "string" && i.path.length < 4096 && imageTypeOfPath(i.path)) images.push({ path: i.path });
      else if (typeof i.data === "string" && typeof i.mediaType === "string" && Object.values(IMAGE_TYPES).includes(i.mediaType) && i.data.length <= Math.ceil(MAX_IMAGE_BYTES / 3) * 4 && /^[A-Za-z0-9+/]+=*$/.test(i.data))
        images.push({ name: typeof i.name === "string" && i.name.trim() ? i.name.slice(0, 200) : defaultName(i.mediaType), mediaType: i.mediaType, data: i.data });
    }
    if (images.length) out.images = images;
  }
  const a = isObj(o.anchor) ? o.anchor : undefined;
  if (a && finite(a.x) && finite(a.y) && finite(a.width) && finite(a.height) && a.width >= 0 && a.height >= 0) out.anchor = { x: a.x, y: a.y, width: a.width, height: a.height };
  return out;
}

/** A picture file's media type by its extension; undefined for anything else. */
export function imageTypeOfPath(path: string): string | undefined {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
  return ext ? IMAGE_TYPES[ext] : undefined;
}

const defaultName = (type: string) => `image.${Object.entries(IMAGE_TYPES).find(([, t]) => t === type)?.[0] ?? "png"}`;

/**
 * The agent to show: the one asked for, else the one last used on this Space, else the Space's own
 * assistant, else the first. `find` is the panel's `linkedAgent` (an id, or `<app>/<agent>` on any
 * machine).
 */
export function pickAgent<A extends { id: string; app: string; peer?: string }>(agents: A[], find: (ref: string) => A | null, wanted?: string, last?: string): A | null {
  return (wanted ? find(wanted) : null) ?? (last ? find(last) : null) ?? agents.find((a) => a.app === "space" && !a.peer) ?? agents[0] ?? null;
}

/** The Quick Chat page's own address on a Space's origin (served from the panel's bundled files). */
export const QUICK_CHAT_PAGE = "/_desktop/quick-chat.html";

/** What the page learns of the client when it starts. */
export type QuickChatInfo = { lang: "en" | "zh"; platform: Platform; brand: string; spaceId: string; spaces: { id: string; name: string }[]; lastAgent?: string };

/** What the main process asks of a shown page: an agent, text added to the field unsent, pictures attached. */
export type QuickChatCommand = { agent?: string; text?: string; images?: QuickImage[] };

/** `window.quickChat`, the Quick Chat window's bridge (src/preload/quick-chat.ts). */
export type QuickChatBridge = {
  info(): Promise<QuickChatInfo>;
  /** The page has drawn and listens for commands. */
  ready(): void;
  /** The height the page needs (CSS px); the window grows or shrinks upward to it. */
  resize(height: number): void;
  hide(): void;
  /** The agent now shown, remembered for this Space. */
  agent(id: string): void;
  /** Show this Space's Quick Chat instead. */
  space(id: string): void;
  /** The main window, on this Space. */
  showMain(): void;
  onCommand(fn: (c: QuickChatCommand) => void): () => void;
};

/** The bridge's channels (ipcMain side: src/main/features/quick-chat.ts). */
export const QC = {
  info: "quick-chat:info",
  ready: "quick-chat:ready",
  resize: "quick-chat:resize",
  hide: "quick-chat:hide",
  agent: "quick-chat:agent",
  space: "quick-chat:space",
  showMain: "quick-chat:show-main",
  picking: "quick-chat:picking",
  command: "quick-chat:command",
} as const;

/** What Settings and the tray read of Quick Chat (`state.features["quick-chat"]`). */
export type QuickChatState = { shortcut: ShortcutId; accelerator: string | null; registered: boolean; taken: boolean; wayland: boolean; /** What starts this client from a system shortcut. */ command: string };

declare module "./ipc.ts" {
  interface Invokes {
    /** Settings › Quick Chat: the global shortcut. */
    "quickChat.setShortcut": (id: ShortcutId) => Result<true>;
    "quickChat.open": () => void;
  }
}
