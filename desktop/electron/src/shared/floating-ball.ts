/**
 * The floating ball's rules in this client (docs/electron-desktop.md#the-floating-ball), on top of
 * core's (src/core/floating-ball.ts: the ball's and the dial's geometry, the four
 * sections, the slots, which agent takes a section's work, what a drag offers), used here as they
 * are. What is added: the windows around
 * the ball and the dial, the saved settings, the drag, what the page draws per section, and the
 * Quick Chat request a click or a drop makes. No Electron here; coordinates are the screen's, y
 * pointing down, in DIP.
 */
import { type Catalogue, type Entry, entryKey, pickText } from "../core/catalogue.ts";
import {
  DIAL_DIAMETER,
  DIAL_WINDOW,
  DIAMETER,
  type DialEntry,
  EMPTY_SLOT,
  FALLBACK_TITLE,
  HUB_DIAMETER,
  origin,
  type Point,
  type Rect,
  refFor,
  SECTIONS,
  type Section,
  slot,
  withLead,
} from "../core/floating-ball.ts";
import type { QuickChatOpen, QuickImage } from "./quick-chat.ts";
import type { Result } from "./ipc.ts";
import type { overlaySupport } from "./overlay.ts";

export { DIAL_DIAMETER, DIAL_WINDOW, DIAMETER, HUB_DIAMETER, SECTIONS, type Point, type Rect, type Section };

/** Room around the ball for its shadow: the ball's window is this much bigger on every side. */
export const BALL_PAD = 10;
export const BALL_WINDOW = DIAMETER + 2 * BALL_PAD;
/** A press that moves this far (|dx| + |dy|) is a drag, not a click. */
export const DRAG_SLOP = 3;
/** The dial closes once the pointer has been this far out of the disc for `CLOSE_TICKS` looks, 100 ms apart. */
export const CLOSE_SLACK = 6;
export const CLOSE_TICKS = 3;
/** A pointer resting this long on the ball opens the dial (one passing over it does not). */
export const OPEN_DELAY_MS = 120;
/** A dropped picture can be at most this big (core's `ballTooLarge`). */
export const MAX_PICTURE = 5 * 1024 * 1024;

// ---------------------------------------------------------------- settings

/** Settings › Floating Ball, kept under `features.floatingBall`: shown or not, where (the ball's top-left), and each Space's sections (core's slots, by connection id). */
export type BallSettings = { enabled: boolean; origin?: Point; slots: Record<string, string[]> };

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The saved settings, every field checked on its own; the ball is off until turned on. */
export function parseBallSettings(raw: unknown): BallSettings {
  const o = isObj(raw) ? raw : {};
  const p = isObj(o.origin) && isNum(o.origin.x) && isNum(o.origin.y) ? { x: Math.round(o.origin.x), y: Math.round(o.origin.y) } : undefined;
  const slots: Record<string, string[]> = {};
  if (isObj(o.slots))
    for (const [id, v] of Object.entries(o.slots)) if (/^[A-Za-z0-9-]{1,64}$/.test(id) && Array.isArray(v)) slots[id] = v.slice(0, SECTIONS.length).map((s) => (typeof s === "string" && s.length <= 300 ? s : ""));
  return { enabled: o.enabled === true, ...(p ? { origin: p } : {}), slots };
}

/** A section's choice from Settings: "" the default, `-` none, else an entry key of the catalogue. */
export const isSlotValue = (v: unknown): v is string => typeof v === "string" && (v === "" || v === EMPTY_SLOT || /^(app|agent):[\w./-]{1,200}$/.test(v));

// ---------------------------------------------------------------- where the ball stands

export type Display = { workArea: Rect };

const contains = (r: Rect, p: Point) => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
const distance = (r: Rect, p: Point) => Math.hypot(Math.max(r.x - p.x, 0, p.x - (r.x + r.width)), Math.max(r.y - p.y, 0, p.y - (r.y + r.height)));

/**
 * The ball's top-left on the displays there are now: its saved place on the display that has it
 * (else the nearest one, so an unplugged screen does not take the ball with it), kept inside that
 * display's work area (core's `origin`); with no saved place, core's default on the primary one.
 */
export function placeBall(saved: Point | undefined, displays: Display[], primary: Display): Point {
  const size = { width: DIAMETER, height: DIAMETER };
  // Whole pixels: Electron centres a window whose x or y is not an integer (a third of a 1000 px work area is not).
  const whole = (p: Point): Point => ({ x: Math.round(p.x), y: Math.round(p.y) });
  if (!saved) return whole(origin(undefined, size, primary.workArea));
  const mid = { x: saved.x + DIAMETER / 2, y: saved.y + DIAMETER / 2 };
  const on = displays.find((d) => contains(d.workArea, mid)) ?? [...displays].sort((a, b) => distance(a.workArea, mid) - distance(b.workArea, mid))[0] ?? primary;
  return whole(origin(saved, size, on.workArea));
}

/** The display a point is on, else the nearest. */
export function displayAt<D extends Display>(p: Point, displays: D[], primary: D): D {
  return displays.find((d) => contains(d.workArea, p)) ?? [...displays].sort((a, b) => distance(a.workArea, p) - distance(b.workArea, p))[0] ?? primary;
}

export const ballRect = (o: Point): Rect => ({ x: o.x, y: o.y, width: DIAMETER, height: DIAMETER });
export const ballCenter = (o: Point): Point => ({ x: o.x + DIAMETER / 2, y: o.y + DIAMETER / 2 });
/** The closed ball's window: the ball and the room for its shadow. */
export const ballWindow = (o: Point): Rect => ({ x: Math.round(o.x - BALL_PAD), y: Math.round(o.y - BALL_PAD), width: BALL_WINDOW, height: BALL_WINDOW });
/** The open dial's window, centred on the dial (core's `dialCenter` keeps that whole on the screen). */
export const dialWindow = (center: Point): Rect => ({ x: Math.round(center.x - DIAL_WINDOW / 2), y: Math.round(center.y - DIAL_WINDOW / 2), width: DIAL_WINDOW, height: DIAL_WINDOW });

/** The ball dragged: where it started, plus how far the pointer went since the press. */
export const dragged = (start: Point, pressed: Point, now: Point): Point => ({ x: Math.round(start.x + now.x - pressed.x), y: Math.round(start.y + now.y - pressed.y) });
export const isDrag = (pressed: Point, now: Point) => Math.abs(now.x - pressed.x) + Math.abs(now.y - pressed.y) > DRAG_SLOP;

/** Whether a point of the window (CSS px from its top-left) is on what it draws: the ball, or the dial's disc. Elsewhere clicks go through. */
export function onShape(p: Point, open: boolean, center: Point): boolean {
  const r = open ? DIAL_DIAMETER / 2 + 2 : DIAMETER / 2;
  return Math.hypot(p.x - center.x, p.y - center.y) <= r;
}

/** The pointer is out of the open dial (a little slack past the rim), for the close timer. */
export const outsideDial = (pointer: Point, center: Point) => Math.hypot(pointer.x - center.x, pointer.y - center.y) > DIAL_DIAMETER / 2 + CLOSE_SLACK;

/**
 * The close timer's count after one look: one more while the pointer is out of the dial, back to 0
 * when it is on it. A dial not on the screen yet (its window still the ball's, waiting for the page
 * to hide, main/features/floating-ball.ts `reshape`) counts nothing: the pointer cannot have left
 * what is not shown, and a page slow to answer must not turn a hover into nothing.
 */
export const ticksAway = (ticks: number, out: boolean, shown: boolean) => (shown && out ? ticks + 1 : 0);

// ---------------------------------------------------------------- what the dial shows

/** One section as the page draws it. */
export type DialItem = {
  title: string;
  /** An emoji, or a picture's URL (on the Space's origin); absent draws the section's symbol. */
  icon?: string;
  /** An agent: its picture is cut round. */
  round: boolean;
  /** It has an agent: a click opens Quick Chat on it and a picture may be dropped on it. */
  usable: boolean;
  /** Settings left it empty: a dashed circle with a plus. */
  hidden: boolean;
};

const isPictureIcon = (icon: string) => /^(\/|\.|https?:)/i.test(icon);

/** Each section's title, icon and state, from core's `resolveDial`; `picture` turns an icon path into a URL the page can load. */
export function dialItems(resolved: Record<Section, DialEntry>, lang: string, picture: (icon: string) => string | undefined): Record<Section, DialItem> {
  const out = {} as Record<Section, DialItem>;
  for (const s of SECTIONS) {
    const d = resolved[s];
    const e = d.entry;
    const icon = e?.icon ? (isPictureIcon(e.icon) ? picture(e.icon) : e.icon) : undefined;
    out[s] = { title: e ? entryTitle(e, lang) : FALLBACK_TITLE[s], ...(icon ? { icon } : {}), round: e?.kind === "agent", usable: !!d.agent && !d.hidden, hidden: d.hidden };
  }
  return out;
}

export const entryTitle = (e: Entry, lang: string) => {
  const t = pickText(e.title, e.i18n, "title", lang);
  return e.peer ? `${t} · ${e.peer}` : t;
};

/** What the hub says: the section under the pointer ("Send to …" during a drag, "Add in Settings…" for an empty one), a refusal while it shows, nothing otherwise. */
export function hubLabel(items: Record<Section, DialItem>, highlighted: Section | undefined, dragging: boolean, words: { addInSettings: string; sendTo: (name: string) => string }): string | undefined {
  if (!highlighted) return undefined;
  const it = items[highlighted];
  if (it.hidden) return words.addInSettings;
  if (dragging && it.usable) return words.sendTo(it.title);
  return it.title;
}

/** The choices of one section in Settings, as core's Linux settings list them: the default (naming the app it is), none, every app, every agent. */
export function slotChoices(catalogue: Catalogue | undefined, section: Section, lang: string, words: { byDefault: (name: string) => string; none: string }): { value: string; label: string }[] {
  const pool = section === "assistant" ? (catalogue?.agents ?? []) : (catalogue?.apps ?? []);
  const ref = refFor(section, pool.map((e) => e.ref));
  const fallback = pool.find((e) => e.ref === ref);
  return [
    { value: "", label: words.byDefault(fallback ? entryTitle(fallback, lang) : FALLBACK_TITLE[section]) },
    { value: EMPTY_SLOT, label: words.none },
    ...(catalogue?.apps ?? []).map((e) => ({ value: entryKey(e), label: entryTitle(e, lang) })),
    ...(catalogue?.agents ?? []).map((e) => ({ value: entryKey(e), label: entryTitle(e, lang) })),
  ];
}

/** A section's current choice for a Space: "" for the default. */
export const slotValue = (section: Section, slots: string[] | undefined) => slot(section, slots) ?? "";

// ---------------------------------------------------------------- Quick Chat

/** A picture as the ball's page hands it over: its name, its type and its bytes as a data URL. */
export type QuickChatImage = { name: string; type: string; dataUrl: string };

/**
 * What `ctx.commands.run("quickChat.open", request)` gets (src/main/features/quick-chat.ts, checked
 * there by `parseOpen`): the Space, the agent (`<app>/<name>`, `<peer>/<app>/<name>`), text to start
 * the message with, the pictures to attach as Quick Chat takes them, and the ball's screen
 * rectangle to stand beside.
 */
export type QuickChatRequest = QuickChatOpen & { images?: QuickImage[] };

/** The page's picture as Quick Chat takes it: its type and its base64 bytes, without the data URL's head. */
export const quickImage = (i: QuickChatImage): QuickImage => ({ name: i.name, mediaType: i.type, data: i.dataUrl.slice(i.dataUrl.indexOf(",") + 1) });

/**
 * The request a section makes (a click, or a picture dropped on it): its agent; an app without an
 * agent hands its work to Space Assistant with a line saying where it goes (core's `withLead`).
 * Undefined when the section has no agent (it then does nothing).
 */
export function sectionRequest(spaceId: string, d: DialEntry, lead: string, anchor: Rect, image?: QuickChatImage): QuickChatRequest | undefined {
  if (!d.agent || d.hidden) return undefined;
  return { spaceId, agent: d.agent, ...(d.borrowed ? { text: withLead("", lead) } : {}), ...(image ? { images: [quickImage(image)] } : {}), anchor };
}

/**
 * A picture dropped on the hub. This client has no picture-share flow (pick the app that keeps it,
 * `POST /api/capture/image`) and the web panel has no such page, so the hub hands the picture to Space Assistant through Quick Chat, as a section without
 * an agent of its own does.
 */
export function hubRequest(spaceId: string, assistant: string | undefined, anchor: Rect, image: QuickChatImage): QuickChatRequest {
  return { spaceId, ...(assistant ? { agent: assistant } : {}), images: [quickImage(image)], anchor };
}

/** The types a Space's chat takes (src/space/agents/images.ts `CHAT_IMAGE_TYPES`); Quick Chat drops any other. */
const IMAGE_DATA = /^data:(image\/(?:png|jpeg|gif|webp));base64,[A-Za-z0-9+/]+=*$/;

/** A picture from the page, checked: a data URL of a type the chat takes, at most `MAX_PICTURE` bytes, a plain name. */
export function decodeImage(v: unknown): QuickChatImage | undefined {
  if (!isObj(v) || typeof v.dataUrl !== "string" || typeof v.name !== "string") return undefined;
  if (v.dataUrl.length > Math.ceil((MAX_PICTURE * 4) / 3) + 64) return undefined;
  const m = IMAGE_DATA.exec(v.dataUrl);
  if (!m) return undefined;
  const name = v.name.replace(/[\\/\0-\x1f]/g, "").slice(0, 120) || "Image";
  return { name, type: m[1]!, dataUrl: v.dataUrl };
}

/** What a dropped file is to the ball: taken, or refused with core's reason. */
export function checkPicture(files: { type: string; size: number }[], isPicture: (type: string) => boolean): "ok" | "several" | "not-a-picture" | "too-large" {
  if (files.length !== 1) return files.length ? "several" : "not-a-picture";
  const f = files[0]!;
  if (!isPicture(f.type)) return "not-a-picture";
  return f.size > MAX_PICTURE ? "too-large" : "ok";
}

export { EMPTY_SLOT };

/** What Settings › Floating Ball draws (`state.features.floatingBall`). */
export type BallPrefsView = {
  support: ReturnType<typeof overlaySupport>;
  enabled: boolean;
  space?: { id: string; name: string };
  sections: { section: Section; value: string; choices: { value: string; label: string }[] }[];
};

declare module "./ipc.ts" {
  interface Invokes {
    /** Settings › Floating Ball: show or hide it, or set one section of a Space (`value`: "" default, "-" none, an entry key). */
    "floatingBall.set": (patch: { enabled: boolean } | { space: string; section: string; value: string }) => Result<true>;
  }
}
