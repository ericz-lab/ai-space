import type { PlayerInfo, SourcesList } from "./desktop-player.ts";
import { type DeskRecord, type DeskStatus, type Machine, machineState, mergeRecent } from "./desktop-rules.ts";
import type { MachineView } from "./DesktopViews.tsx";

/**
 * The Desktop preview's fixed data (desktop-preview.tsx): six machines in every state a card can
 * show, their recent sessions, a session's player info, and a plausible desktop drawn on the canvas.
 * `HERE` is the same list seen from a panel on the Mac itself, with its desktop on.
 */

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;

export const MACHINES: Machine[] = [
  { name: "MacBook-Pro", enabled: false, health: "ok" },
  { name: "ubuntu-studio", peer: "ubuntu-studio", enabled: true, health: "ok", link: "mesh-direct" },
  { name: "david", peer: "david", enabled: true, health: "ok", link: "mesh-relay" },
  { name: "thinkbook", peer: "thinkbook", enabled: false, health: "ok", link: "hub" },
  { name: "office-pc", peer: "office-pc", enabled: true, health: "ok", link: "hub" },
  { name: "seoul", peer: "seoul", enabled: true, health: "down", link: "hub" },
];

const rec = (id: string, ago: number, long: number | undefined, reason?: string): DeskRecord => ({
  id,
  startedAt: Date.now() - ago,
  ...(long !== undefined ? { endedAt: Date.now() - ago + long } : {}),
  ...(reason ? { reason } : {}),
  path: "channel",
  mode: "video",
  agent: "",
  frames: 0,
  bytes: 0,
});

const base: DeskStatus = { enabled: true, modes: ["video", "pictures"], missing: [], viewOnly: false, passphrase: false, idleMs: 30 * MIN, maxSessions: 2, active: 0, machines: [] };

export const STATUSES: Record<string, DeskStatus | undefined> = {
  // This Mac: a supported system with the desktop not turned on, so its card says how (with the macOS grants).
  "MacBook-Pro": { ...base, enabled: false, modes: [], platform: "darwin", supported: true, program: "AI Space Screen", machines: MACHINES, recent: [] },
  "ubuntu-studio": {
    ...base,
    platform: "linux",
    encoder: "x264enc",
    source: "portal",
    locked: false,
    unlock: false,
    // A HiDPI screen: wider than sharp sends, so the host offers full.
    qualities: ["auto", "full", "sharp", "balanced", "smooth"],
    recent: [rec("u1", 2 * H, 47 * MIN, "closed"), rec("u2", 3 * D, 31 * MIN, "idle"), rec("u3", 4 * D, 40_000, "helper exited with 1: pipewiresrc: no stream")],
  },
  david: {
    ...base,
    platform: "linux",
    encoder: "vah264enc",
    locked: true,
    unlock: true,
    qualities: ["auto", "sharp", "balanced", "smooth"],
    recent: [rec("d1", 26 * H, 12 * MIN, "screen locked"), rec("d2", 2 * D, 5 * MIN, "the sharing dialog was declined"), rec("d3", 6 * D, 2 * H, "locked by the viewer"), rec("d4", 3 * H, 22 * MIN, "dropped")],
  },
  thinkbook: undefined,
  // A Windows peer that turned the desktop on: its system has no desktop host yet.
  "office-pc": { ...base, modes: [], platform: "win32", supported: false, missing: ["no desktop host for win32 yet (Linux and macOS, docs/desktop.md#rollout)"], recent: [] },
  seoul: undefined,
};

export const views = (machines = MACHINES, statuses = STATUSES): MachineView[] => machines.map((m) => ({ machine: m, status: statuses[m.name], state: machineState(m, statuses[m.name]) }));

/** The panel on the Mac itself, its desktop on: its own card is the screen being looked at (`here`). */
export const HERE_MACHINES: Machine[] = MACHINES.map((m) => (m.name === "MacBook-Pro" ? { ...m, enabled: true } : m));
export const HERE_STATUSES: Record<string, DeskStatus | undefined> = {
  ...STATUSES,
  "MacBook-Pro": { ...base, platform: "darwin", supported: true, encoder: "videotoolbox", source: "screencapturekit", locked: false, unlock: false, lockable: false, here: true, qualities: ["auto", "full", "sharp", "balanced", "smooth"], machines: HERE_MACHINES, recent: [] },
};
export const recentRows = () => mergeRecent(MACHINES.map((m) => ({ machine: m.name, recent: STATUSES[m.name]?.recent })));

/** No machine offers its screen: every one off or down. */
export const EMPTY_MACHINES: Machine[] = [
  { name: "MacBook-Pro", enabled: false, health: "ok" },
  { name: "thinkbook", peer: "thinkbook", enabled: false, health: "ok", link: "hub" },
];

export const SESSION_INFO: PlayerInfo = {
  state: "open",
  mode: "video",
  modes: ["video", "pictures"],
  width: 1920,
  height: 1200,
  encoder: "x264enc",
  input: true,
  fps: 24,
  kbps: 1240,
  delayMs: 35,
  quality: "auto",
  path: "channel",
  drawn: true,
  frameWidth: 1920,
  frameHeight: 1200,
  // A 2880x1800 screen scaled to 1920 wide; 22 pictures drawn per second here.
  sourceWidth: 2880,
  sourceHeight: 1800,
  drawnFps: 22,
};

/** A Mac peer that offers its displays and windows (the Source group of the Display menu). */
export const MAC_VIEW: MachineView = {
  machine: { name: "mac-studio", peer: "mac-studio", enabled: true, health: "ok", link: "mesh-direct" },
  status: { ...base, platform: "darwin", supported: true, encoder: "videotoolbox", source: "screencapturekit", locked: false, unlock: false, lockable: false, qualities: ["auto", "full", "sharp", "balanced", "smooth"], sources: ["displays", "windows"], program: "AI Space Screen", machines: [] },
  state: "ready",
};

/** Two displays and a window list with long titles, an untitled window and a Chinese app. */
export const SOURCES: SourcesList = {
  type: "sources",
  displays: [
    { id: 1, name: "Built-in Retina Display", width: 1512, height: 982, pixelWidth: 3024, pixelHeight: 1964, main: true },
    { id: 69733632, name: "LG UltraFine 5K Display (DisplayPort, Thunderbolt 3)", width: 2560, height: 1440, pixelWidth: 5120, pixelHeight: 2880, main: false },
  ],
  windows: [
    { id: 4211, app: "Safari", title: "ai-space/docs/desktop.md at feat/desktop-direct-and-polish · ericz-lab/ai-space · GitHub — a long title that has to be cut", width: 1440, height: 900, onScreen: true },
    { id: 4212, app: "Terminal", title: "eric@mac-studio: ~/my-software/ai-space — zsh — 160×48", width: 1120, height: 720, onScreen: true },
    { id: 4213, app: "Mail", title: "Inbox — 2,341 messages, 12 unread", width: 1280, height: 800, onScreen: true },
    { id: 4214, app: "微信", title: "文件传输助手", width: 960, height: 680, onScreen: true },
    { id: 4215, app: "Notes", title: "Groceries", width: 800, height: 600, onScreen: false },
    { id: 4216, app: "Xcode", title: "AISpace — AppModel.swift", width: 1600, height: 1000, onScreen: false },
    { id: 4217, app: "Finder", title: "", width: 900, height: 560, onScreen: false },
    { id: 4218, app: "Preview", title: "screenshot-2026-12-08-at-14.32.07-with-a-very-long-file-name.png", width: 1000, height: 700, onScreen: false },
  ],
};

/** A session on the Mac, on its main display, with the list already in hand. */
export const MAC_SESSION_INFO: PlayerInfo = { ...SESSION_INFO, encoder: "videotoolbox", quality: "full", width: 3024, height: 1964, frameWidth: 3024, frameHeight: 1964, sourceWidth: 3024, sourceHeight: 1964, source: { display: 1 }, sources: SOURCES };

/** A plausible Linux desktop at 1920×1200: wallpaper, top bar, a dock, an editor and a terminal. */
export function drawFakeDesktop(canvas: HTMLCanvasElement): void {
  const W = 1920;
  const Hh = 1200;
  canvas.width = W;
  canvas.height = Hh;
  const c = canvas.getContext("2d");
  if (!c) return;
  const sky = c.createLinearGradient(0, 0, W, Hh);
  sky.addColorStop(0, "#1d2b53");
  sky.addColorStop(0.55, "#3b2a6b");
  sky.addColorStop(1, "#c0566b");
  c.fillStyle = sky;
  c.fillRect(0, 0, W, Hh);
  // Soft hills.
  c.fillStyle = "rgba(15, 20, 45, 0.55)";
  c.beginPath();
  c.moveTo(0, 900);
  c.bezierCurveTo(500, 760, 900, 1000, 1400, 840);
  c.bezierCurveTo(1650, 760, 1820, 820, W, 780);
  c.lineTo(W, Hh);
  c.lineTo(0, Hh);
  c.fill();
  // Top bar.
  c.fillStyle = "#0c0d12";
  c.fillRect(0, 0, W, 36);
  c.fillStyle = "#e9eaee";
  c.font = "600 17px system-ui, sans-serif";
  c.textBaseline = "middle";
  c.fillText("Activities", 22, 18);
  c.textAlign = "center";
  c.fillText("Mon 14:32", W / 2, 18);
  c.textAlign = "left";
  for (let i = 0; i < 3; i++) {
    c.beginPath();
    c.arc(W - 90 + i * 26, 18, 6, 0, Math.PI * 2);
    c.fill();
  }
  // Dock.
  c.fillStyle = "rgba(20, 22, 30, 0.78)";
  roundRect(c, 14, 300, 76, 520, 18);
  c.fill();
  const dock = ["#e95420", "#3d8fd1", "#2ec27e", "#f6d32d", "#9141ac", "#77767b"];
  dock.forEach((col, i) => {
    c.fillStyle = col;
    roundRect(c, 28, 322 + i * 82, 48, 48, 12);
    c.fill();
  });
  // An editor window.
  windowAt(c, 180, 110, 1060, 760, "main.ts — ai-space");
  c.fillStyle = "#1e1f26";
  c.fillRect(180, 150, 220, 720);
  c.font = "15px ui-monospace, Menlo, monospace";
  const tree = ["src", "  space", "  web", "    Desktop.tsx", "    desktop-player.ts", "  cli", "docs", "package.json"];
  tree.forEach((l, i) => {
    c.fillStyle = i === 3 ? "#ffffff" : "#9aa0ad";
    c.fillText(l, 198, 180 + i * 28);
  });
  const code: [string, string][] = [
    ["#c678dd", "export function"],
    ["#61afef", "  pictureSize(stage, pic, scale) {"],
    ["#abb2bf", "    if (!pic.w || !pic.h) return { w: 0, h: 0 };"],
    ["#abb2bf", "    let k = Math.min(stage.w / pic.w, stage.h / pic.h);"],
    ["#e5c07b", "    if (scale === \"fit\") k = Math.min(k, 1);"],
    ["#abb2bf", "    return { w: pic.w * k, h: pic.h * k };"],
    ["#abb2bf", "  }"],
    ["#5c6370", "// The canvas's box is the drawn picture."],
    ["#c678dd", "const"],
    ["#98c379", "  hint = \"Click the picture to control it\";"],
  ];
  code.forEach(([col, l], i) => {
    c.fillStyle = "#4b5263";
    c.fillText(String(i + 1).padStart(2, " "), 420, 182 + i * 30);
    c.fillStyle = col;
    c.fillText(l, 460, 182 + i * 30);
  });
  // A terminal window.
  windowAt(c, 1040, 520, 760, 520, "eric@ubuntu-studio: ~");
  c.fillStyle = "#101114";
  c.fillRect(1040, 560, 760, 480);
  const term = ["$ bun test ./src/web", "bun test v1.3.4", "", " 412 pass", " 0 fail", " 1204 expect() calls", "Ran 412 tests across 58 files. [3.21s]", "$ █"];
  term.forEach((l, i) => {
    c.fillStyle = l.includes("pass") ? "#5fd38d" : "#d8dae0";
    c.fillText(l, 1062, 594 + i * 28);
  });
  // The host's own pointer, drawn into the picture.
  c.fillStyle = "#fff";
  c.strokeStyle = "#000";
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(760, 600);
  c.lineTo(760, 628);
  c.lineTo(767, 621);
  c.lineTo(773, 634);
  c.lineTo(778, 632);
  c.lineTo(772, 619);
  c.lineTo(782, 619);
  c.closePath();
  c.fill();
  c.stroke();
}

function windowAt(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, title: string): void {
  c.save();
  c.shadowColor = "rgba(0,0,0,0.45)";
  c.shadowBlur = 40;
  c.shadowOffsetY = 12;
  c.fillStyle = "#282c34";
  roundRect(c, x, y, w, h, 12);
  c.fill();
  c.restore();
  c.fillStyle = "#2f333d";
  roundRect(c, x, y, w, 40, 12);
  c.fill();
  c.fillRect(x, y + 28, w, 12);
  c.fillStyle = "#d7dae0";
  c.font = "600 15px system-ui, sans-serif";
  c.textAlign = "center";
  c.fillText(title, x + w / 2, y + 21);
  c.textAlign = "left";
  ["#ff5f57", "#febc2e", "#28c840"].forEach((col, i) => {
    c.fillStyle = col;
    c.beginPath();
    c.arc(x + w - 70 + i * 22, y + 20, 7, 0, Math.PI * 2);
    c.fill();
  });
}

function roundRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}
