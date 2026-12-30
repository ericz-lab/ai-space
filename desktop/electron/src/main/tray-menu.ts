/**
 * The tray's menu as data (src/main/tray.ts shows it), for the macOS menu bar and the Windows
 * notification area: each saved Space with its state (Sign In, Offline, "N working"), up to
 * three running turns (each opens its conversation) and up to four unread threads (each opens its
 * link or the Inbox) with the Inbox and its count; then Quick Chat, Screenshot Order, Live Desk
 * (Start, or Stop while it runs), Open, Settings, Quit. Beside
 * the macOS icon stands the unread count of the Space on show, as its Inbox tile has it. No
 * Electron here.
 */
import type { MenuItemConstructorOptions } from "electron";
import type { Key, Vars } from "../shared/i18n.ts";
import { type LocalSpaceView, localTrayLine } from "../shared/local-space.ts";
import { badgeCount, badgeText } from "../shared/live.ts";
import { totalUnread } from "../shared/notifications.ts";
import type { Ctx } from "./ctx.ts";
import type { Space } from "./spaces.ts";

export type TraySpace = {
  id: string;
  name: string;
  selected: boolean;
  /** The state line under the name ("2 working", "Offline", "Connecting…"); absent when there is nothing to say. */
  state?: string;
  /** The Sign In item's label, when the Space wants a sign-in. */
  signIn?: string;
  runs: { id: string; label: string }[];
  unread: { thread: string; label: string }[];
  /** "Inbox (3 unread)", while something is unread. */
  inbox?: string;
};

export type TrayModel = {
  tooltip: string;
  /**
   * The text beside the icon in the macOS menu bar: the unread count of the Space on show, the
   * number its Inbox tile and the bar's Panel tab carry, or "". Each Space's own count is in the
   * menu and the sum of all in the tooltip, so other Spaces' feeds do not fill the menu bar.
   */
  title: string;
  /** An agent works on some Space: the icon carries a dot. */
  working: boolean;
  spacesLabel: string;
  spaces: TraySpace[];
  quickChat: { label: string; accelerator?: string } | null;
  /** Quick Order's Screenshot Order… with its shortcut (src/main/features/quick-order.ts). */
  quickOrder: { label: string; accelerator?: string } | null;
  /** Live Desk's Start (with its shortcut) or Stop while a session runs (src/main/features/livedesk.ts). */
  liveDesk: { label: string; accelerator?: string } | null;
  /** This computer's Space: its status line, and Start while the client's own Server is stopped; absent with none here. */
  local?: { status: string; start?: string };
  open: string;
  preferences: string;
  quit: string;
};

export type TrayActions = {
  open: () => void;
  select: (id: string) => void;
  signIn: (id: string) => void;
  run: (spaceId: string, runId: string) => void;
  thread: (spaceId: string, thread: string) => void;
  inbox: (spaceId: string) => void;
  quickChat: () => void;
  quickOrder: () => void;
  liveDesk: () => void;
  startLocal: () => void;
  /** This computer's Space's status line: Settings at its section. */
  localSettings: () => void;
  preferences: () => void;
  quit: () => void;
};

const LOCAL_STATUS = { running: "localTrayRunning", silent: "localTraySilent", stopped: "localTrayStopped", updating: "localTrayUpdating" } as const satisfies Record<string, Key>;

const STATUS: Record<string, Key> = { connecting: "statusConnecting", unreachable: "trayOffline", incompatible: "statusIncompatible", unpaired: "unpairedState" };

/** What the tray shows of one Space. */
export function traySpace(t: (key: Key, vars?: Vars) => string, sp: Pick<Space, "conn" | "monitor">, selected: boolean): TraySpace {
  const kind = sp.monitor.status.kind;
  const live = sp.monitor.live;
  const ready = kind === "ready";
  const unread = ready ? (live.inbox ?? []).filter((i) => i.unread && !i.done) : [];
  return {
    id: sp.conn.id,
    name: sp.conn.name,
    selected,
    ...(ready ? (live.running.length ? { state: t("agentsWorking", { n: live.running.length }) } : {}) : kind === "signin" ? {} : { state: t(STATUS[kind] ?? "statusConnecting") }),
    ...(kind === "signin" ? { signIn: t("traySignIn") } : {}),
    runs: ready ? live.running.slice(0, 3).map((r) => ({ id: r.id, label: clip(r.message || r.agent) })) : [],
    unread: unread.slice(0, 4).map((i) => ({ thread: i.thread, label: clip(`${i.title?.trim() || i.app}: ${i.text}`) })),
    ...(ready && live.unread > 0 ? { inbox: t("trayInboxUnread", { n: live.unread }) } : {}),
  };
}

export function trayModel(
  ctx: { brand: string; i18n: Pick<Ctx["i18n"], "t">; connections: { all(): { id: string }[] }; spaces: { selected(): Pick<Space, "conn"> | undefined; get(id: string): Pick<Space, "conn" | "monitor"> | undefined } },
  quickChat: { accelerator?: string } | null = null,
  local?: LocalSpaceView,
  quickOrder: { accelerator?: string } | null = null,
  liveDesk: { accelerator?: string; running: boolean } | null = null,
): TrayModel {
  const t = ctx.i18n.t;
  const sel = ctx.spaces.selected();
  const spaces = ctx.connections
    .all()
    .map((c) => ctx.spaces.get(c.id))
    .filter((sp): sp is Pick<Space, "conn" | "monitor"> => !!sp);
  const unread = totalUnread(spaces.map((sp) => (sp.monitor.status.kind === "ready" ? sp.monitor.live : undefined)));
  const working = spaces.reduce((n, sp) => n + (sp.monitor.status.kind === "ready" ? sp.monitor.live.running.length : 0), 0);
  const line = localTrayLine(local);
  const tip = [ctx.brand, ...(unread ? [t("unread", { n: unread })] : []), ...(working ? [t("agentsWorking", { n: working })] : [])];
  return {
    tooltip: tip.join(" · "),
    title: badgeText(sel ? shownUnread(ctx.spaces.get(sel.conn.id)) : 0),
    working: working > 0,
    spacesLabel: t("traySpaces"),
    spaces: spaces.map((sp) => traySpace(t, sp, sp.conn.id === sel?.conn.id)),
    quickChat: quickChat ? { label: t("quickChat"), ...(quickChat.accelerator ? { accelerator: quickChat.accelerator } : {}) } : null,
    quickOrder: quickOrder ? { label: t("quickOrderMenu"), ...(quickOrder.accelerator ? { accelerator: quickOrder.accelerator } : {}) } : null,
    liveDesk: liveDesk ? (liveDesk.running ? { label: t("liveDeskStop") } : { label: t("liveDeskStart"), ...(liveDesk.accelerator ? { accelerator: liveDesk.accelerator } : {}) }) : null,
    ...(line ? { local: { status: t(LOCAL_STATUS[line.status]), ...(line.start ? { start: t("localTrayStart") } : {}) } } : {}),
    open: t("trayOpen", { brand: ctx.brand }),
    preferences: t("preferences"),
    quit: t("trayQuit", { brand: ctx.brand }),
  };
}

/** The unread count of a Space while it answers; 0 while it is offline, signed out or connecting. */
const shownUnread = (sp: Pick<Space, "monitor"> | undefined) => (sp?.monitor.status.kind === "ready" ? badgeCount(sp.monitor.live) : 0);

/** A line of the menu at most this long, with an ellipsis. */
export const clip = (s: string, n = 56) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** The tray's menu as Electron's template (pure, for the test). */
export function trayTemplate(m: TrayModel, a: TrayActions): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];
  if (m.spaces.length) {
    if (m.spaces.length > 1) items.push({ label: m.spacesLabel, enabled: false });
    for (const s of m.spaces) {
      items.push({ label: s.name, type: "radio", checked: s.selected, click: () => a.select(s.id) });
      if (s.state) items.push({ label: `    ${s.state}`, enabled: false });
      if (s.signIn) items.push({ label: `    ${s.signIn}`, click: () => a.signIn(s.id) });
      for (const r of s.runs) items.push({ label: `    ↻ ${r.label}`, click: () => a.run(s.id, r.id) });
      for (const u of s.unread) items.push({ label: `    ● ${u.label}`, click: () => a.thread(s.id, u.thread) });
      if (s.inbox) items.push({ label: `    ${s.inbox}`, click: () => a.inbox(s.id) });
      items.push({ type: "separator" });
    }
  }
  if (m.local) {
    items.push({ label: m.local.status, click: a.localSettings });
    if (m.local.start) items.push({ label: m.local.start, click: a.startLocal });
    items.push({ type: "separator" });
  }
  if (m.quickChat) items.push({ label: m.quickChat.label, ...(m.quickChat.accelerator ? { accelerator: m.quickChat.accelerator, registerAccelerator: false } : {}), click: a.quickChat });
  if (m.quickOrder) items.push({ label: m.quickOrder.label, ...(m.quickOrder.accelerator ? { accelerator: m.quickOrder.accelerator, registerAccelerator: false } : {}), click: a.quickOrder });
  if (m.liveDesk) items.push({ label: m.liveDesk.label, ...(m.liveDesk.accelerator ? { accelerator: m.liveDesk.accelerator, registerAccelerator: false } : {}), click: a.liveDesk });
  items.push({ label: m.open, click: a.open }, { type: "separator" }, { label: m.preferences, click: a.preferences }, { type: "separator" }, { label: m.quit, click: a.quit });
  return items;
}
