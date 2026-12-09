/**
 * What a comment on a whiteboard is on, and finding it again on another version. An item's key is
 * its id; its data keeps its type, words and place, so a version that renamed the id finds the
 * item with the same type and words nearest to where it was. A point on the board has the key
 * `@x,y` and keeps the frame it was in, so it moves with that frame. Pure (no DOM).
 */
import type { Box, PItem, Placed } from "../../../../space/pages/kinds/whiteboard/layout.ts";

type T = (key: string, vars?: Record<string, string | number>) => string;
export type ItemAnchor = { key: string; label: string; detail: string; data: Record<string, unknown>; x: number; y: number };

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const clamp01 = (v: number) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0.5));

/** The words of an item, as people read them. */
export function wordsOf(doc: Placed, it: PItem): string {
  switch (it.type) {
    case "note":
    case "text":
    case "shape":
      return clean(it.text);
    case "frame":
      return clean(it.title);
    case "image":
      return clean(it.alt || it.file);
    case "connector": {
      if (it.label) return clean(it.label);
      const end = (id: string | null) => (id ? cut(wordsOf(doc, doc.items.find((x) => x.id === id) ?? it), 24) || id : "·");
      return `${end(it.from)} → ${end(it.to)}`;
    }
    default:
      return "";
  }
}

function frameOf(doc: Placed, it: { frame?: string }): PItem | undefined {
  return it.frame ? doc.items.find((x) => x.id === it.frame) : undefined;
}

/** The item for the agent: its type, id, words and frame. */
function describe(doc: Placed, it: PItem): string {
  const words = (x: PItem) => cut(wordsOf(doc, x), 300);
  const named = (x: PItem) => `${x.type}${words(x) ? ` "${words(x)}"` : ""} (id \`${x.id}\`)`;
  const f = frameOf(doc, it);
  const inFrame = f ? ` in frame "${cut(wordsOf(doc, f), 80)}" (id \`${f.id}\`)` : "";
  if (it.type === "connector") {
    const end = (id: string | null, at: number[]) => {
      const x = id ? doc.items.find((i) => i.id === id) : undefined;
      return x ? named(x) : `the point (${at[0]}, ${at[1]})`;
    };
    const p = it.points;
    return `connector (id \`${it.id}\`) from ${end(it.from, p[0]!)} to ${end(it.to, p[p.length - 1]!)}${it.label ? `, label "${cut(it.label, 200)}"` : ""}${inFrame ? `,${inFrame}` : ""}`;
  }
  if (it.type === "frame") return `frame "${words(it)}" (id \`${it.id}\`) holding ${it.count} item${it.count === 1 ? "" : "s"}${inFrame}`;
  return `${named(it)}${inFrame}`;
}

/** The anchor of a pick on an item; `at` is the board point pressed. */
export function itemAnchor(doc: Placed, it: PItem, at: { x: number; y: number }, t: T): ItemAnchor {
  const words = cut(wordsOf(doc, it), 40);
  const label = `${t(`whiteboard.type.${it.type}`)}${words ? ` · ${words}` : ""}`;
  // A connector's pin sits on its label (or middle), whatever part of the line was pressed.
  const px = it.type === "connector" ? it.labelAt[0] : at.x;
  const py = it.type === "connector" ? it.labelAt[1] : at.y;
  return {
    key: it.id, label, detail: describe(doc, it),
    data: { type: it.type, text: cut(wordsOf(doc, it), 300), x: Math.round(it.x), y: Math.round(it.y) },
    x: clamp01((px - it.x) / it.w), y: clamp01((py - it.y) / it.h),
  };
}

/** The anchor of a pick on the board itself: the point, the frame it is in, the item nearest to it. */
export function pointAnchor(doc: Placed, at: { x: number; y: number }, t: T): ItemAnchor {
  const x = Math.round(at.x);
  const y = Math.round(at.y);
  const inside = (b: Box) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
  // The innermost frame around the point: the last one drawn (frames are drawn outer first).
  const frame = [...doc.items].reverse().find((i) => i.type === "frame" && inside(i));
  const near = doc.items
    .filter((i) => i.type !== "frame" && i.type !== "group" && i.type !== "connector")
    .map((i) => ({ i, d: Math.hypot(Math.max(i.x - x, 0, x - i.x - i.w), Math.max(i.y - y, 0, y - i.y - i.h)) }))
    .filter((c) => c.d <= 200)
    .sort((a, b) => a.d - b.d)[0]?.i;
  const fw = frame ? cut(wordsOf(doc, frame), 40) || frame.id : "";
  const label = `${t("whiteboard.point")} · ${fw || t("whiteboard.board")}`;
  const parts = [`a point on the board at x ${x}, y ${y} (board units)`];
  if (frame) parts.push(`inside frame "${cut(wordsOf(doc, frame), 80)}" (id \`${frame.id}\`)`);
  if (near) parts.push(`near ${near.type}${wordsOf(doc, near) ? ` "${cut(wordsOf(doc, near), 120)}"` : ""} (id \`${near.id}\`)`);
  const data: Record<string, unknown> = { type: "point", x, y };
  if (frame) Object.assign(data, { frame: frame.id, dx: x - frame.x, dy: y - frame.y });
  return { key: `@${x},${y}`, label, detail: parts.join(", "), data, x: 0.5, y: 0.5 };
}

/**
 * Where an anchor is on this version (board units): the item by its key, else the item with the
 * same type and words nearest to where it was; a point by its frame, else where it was. Null: gone.
 */
export function findAnchor(doc: Placed, key: string, data: Record<string, unknown> | undefined): Box | null {
  const d = data ?? {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  if (key.startsWith("@")) {
    const f = typeof d.frame === "string" ? doc.items.find((i) => i.id === d.frame && i.type === "frame") : undefined;
    const dx = num(d.dx);
    const dy = num(d.dy);
    if (f && dx !== undefined && dy !== undefined) return { x: f.x + dx, y: f.y + dy, w: 0, h: 0 };
    const [x, y] = key.slice(1).split(",").map(Number);
    return Number.isFinite(x) && Number.isFinite(y) ? { x: x!, y: y!, w: 0, h: 0 } : null;
  }
  const byId = doc.items.find((i) => i.id === key && i.type !== "group");
  if (byId && (typeof d.type !== "string" || d.type === byId.type)) return byId;
  const type = d.type;
  const text = typeof d.text === "string" ? clean(d.text) : "";
  if (typeof type !== "string" || !text) return null;
  const x = num(d.x) ?? 0;
  const y = num(d.y) ?? 0;
  const same = doc.items.filter((i) => i.type === type && cut(wordsOf(doc, i), 300) === text);
  same.sort((a, b) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y));
  return same[0] ?? null;
}
