/**
 * The desk pet on the desktop (src/main/features/desk-pet.ts owns the window, the whole width of
 * the screen's bottom): the panel's Claude, the same sheet (src/web/public/pet-claude.webp) and
 * the same markup and styles as the panel's own pet (src/web/Pet.tsx: `.pet`, `.pet-say` in
 * src/web/styles.css), moved by core's PetMotion (desktop/linux/src/core/pet.ts: Pet.tsx's walk,
 * frames and mood table, plus a place to start from, a drag and a size). It hit-tests the pointer
 * so only the sprite takes clicks, and stops while the main process says it is paused.
 */
import { translate } from "../../../../../src/web/messages.ts";
import { bubbleUntilChange, bubbleVisible, CLAUDE, opensRight, type PetMood, PetMotion, spotFraction, spotX } from "../../../../linux/src/core/pet.ts";
import type { OverlayBridge, Rect } from "../../shared/overlay.ts";
import "../../../../../src/web/styles.css";
import "./overlay.css";
import "./pet.css";

declare global {
  interface Window {
    overlay: OverlayBridge;
  }
}

type View = { running: boolean; px: number; spot?: number; dark: boolean; lang: "zh" | "en"; mood?: PetMood; line?: string };

const bridge = window.overlay;
const query = new URLSearchParams(location.search);
const forward = (query.get("platform") ?? "darwin") !== "linux";
const shot = query.get("shot");
if (shot) document.documentElement.classList.add("shot");
const now = () => performance.now() / 1000;
// A screenshot is the same every time: the pet never sets off on a walk by chance.
const random = shot ? () => 0.9 : Math.random;

const box = document.createElement("div");
box.className = "pet";
const say = document.createElement("span");
say.className = "pet-say";
say.setAttribute("role", "status");
const clip = document.createElement("i");
const img = document.createElement("img");
img.alt = "";
img.draggable = false;
clip.append(img);
box.append(clip);
document.getElementById("root")!.append(box);

let v: View | null = null;
let motion: PetMotion | null = null;
let cell = { w: 1, h: 1 };
let timer: ReturnType<typeof setTimeout> | undefined;
let bubbleTimer: ReturnType<typeof setTimeout> | undefined;
let lineSince = 0;
let hover = false;
let through: boolean | undefined;
let lastShape = "";
let press: { sx: number; x0: number; moved: boolean } | null = null;

const loaded = new Promise<void>((res) => {
  img.onload = () => {
    cell = { w: img.naturalWidth / CLAUDE.columns, h: img.naturalHeight / CLAUDE.rows };
    res();
  };
  img.onerror = () => res();
  img.src = `./${CLAUDE.file}`;
});

function draw(): void {
  if (!motion || !v) return;
  const W = v.px;
  const scale = W / cell.w;
  const { column, row } = motion.cell;
  box.style.width = `${W}px`;
  box.style.height = `${Math.round(cell.h * scale)}px`;
  clip.style.width = `${cell.w}px`;
  clip.style.height = `${cell.h}px`;
  img.style.transform = `translate(${-column * cell.w}px, ${-row * cell.h}px)`;
  clip.style.transform = motion.facingLeft ? `translateX(${W}px) scale(${-scale}, ${scale})` : `scale(${scale})`;
  box.style.transform = `translate3d(${motion.x}px,0,0)`;
  // The bubble opens towards the middle of the screen, so it never runs off an edge.
  box.dataset.side = opensRight(motion.x, W, innerWidth) ? "left" : "right";
  shape();
}

/** Linux: the window's input shape is the sprite (and its bubble while it shows, else it would not be drawn). */
function shape(): void {
  if (forward) return;
  const rects: Rect[] = [box.getBoundingClientRect()];
  if (say.classList.contains("on")) rects.push(say.getBoundingClientRect());
  const key = rects.map((r) => `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`).join(";");
  if (key === lastShape) return;
  lastShape = key;
  bridge.send("pet.shape", rects.map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height })));
}

function tick(): void {
  clearTimeout(timer);
  timer = undefined;
  if (!motion || !v?.running) return;
  const wait = motion.advance(now());
  draw();
  timer = setTimeout(tick, wait * 1000);
}

/** The bubble: shown at once when the line changes, then 6 seconds out of 20; pointing at the pet shows it too. */
function bubble(): void {
  clearTimeout(bubbleTimer);
  const line = v?.line;
  if (!line) {
    say.remove();
    return shape();
  }
  if (say.textContent !== line) say.textContent = line;
  if (!say.isConnected) box.prepend(say);
  const elapsed = now() - lineSince;
  const on = hover || !!shot || bubbleVisible(elapsed);
  say.classList.toggle("on", on);
  shape();
  if (v?.running && !shot) bubbleTimer = setTimeout(bubble, bubbleUntilChange(elapsed) * 1000 + 30);
}

async function apply(next: View): Promise<void> {
  const prev = v;
  v = next;
  const root = document.documentElement;
  root.dataset.theme = next.dark ? "dark" : "light";
  root.style.colorScheme = next.dark ? "dark" : "light";
  root.lang = next.lang === "zh" ? "zh-CN" : "en";
  box.title = next.line || next.mood?.open ? "" : translate(next.lang, "pet.clickMe");
  await loaded;
  if (!motion) {
    motion = new PetMotion(CLAUDE, next.px, innerWidth, now(), random);
    if (next.spot !== undefined) motion.drop(spotX(next.spot, innerWidth, next.px), now());
  } else if (prev && prev.px !== next.px) motion.resize(innerWidth, now(), next.px);
  if (next.line !== prev?.line) lineSince = now();
  if (JSON.stringify(next.mood) !== JSON.stringify(prev?.mood)) {
    motion.setMood(next.mood, now());
    if (shot && next.mood?.stay) motion.drop(motion.corner, now());
  }
  if (next.running && !prev?.running && prev) motion.drop(motion.x, now());
  bubble();
  if (next.running) tick();
  else {
    clearTimeout(timer);
    draw();
  }
}

bridge.on("pet.state", (p) => void apply(p as View));
addEventListener("resize", () => {
  motion?.resize(innerWidth, now());
  draw();
});

// The hit test: only the sprite takes the pointer (macOS, Windows: forwarded moves).
const pass = (t: boolean) => {
  if (!forward || through === t) return;
  through = t;
  bridge.send("pet.pass", t);
};
const onSprite = (e: MouseEvent) => {
  const r = box.getBoundingClientRect();
  return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
};
document.addEventListener("mousemove", (e) => {
  if (press) return;
  const on = onSprite(e);
  pass(!on);
  if (on !== hover) {
    hover = on;
    bubble();
  }
});
document.documentElement.addEventListener("mouseleave", () => {
  if (press) return;
  hover = false;
  bubble();
  pass(true);
});

// Drag it along the bottom; a click opens what the mood points at (the main window), else plays the jump.
box.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || !motion) return;
  e.preventDefault();
  box.setPointerCapture(e.pointerId);
  press = { sx: e.screenX, x0: motion.x, moved: false };
});
box.addEventListener("pointermove", (e) => {
  if (!press || !motion) return;
  const dx = e.screenX - press.sx;
  if (!press.moved && Math.abs(dx) <= 3) return;
  press.moved = true;
  motion.hold(press.x0 + dx, now());
  draw();
});
box.addEventListener("pointerup", async () => {
  const p = press;
  press = null;
  if (!p || !motion || !v) return;
  if (p.moved) {
    motion.drop(motion.x, now());
    bridge.send("pet.moved", spotFraction(motion.x, innerWidth, v.px));
  } else {
    const r = (await bridge.invoke("pet.open")) as { opened?: boolean } | undefined;
    if (!r?.opened) motion.click(now());
  }
  tick();
});
box.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  void bridge.invoke("pet.menu");
});

pass(true);
void bridge.invoke("pet.ready");
