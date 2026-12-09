/**
 * The floating ball's page (src/main/features/floating-ball.ts owns the window): the ball, or the
 * open dial around it, drawn to Design Studio's spec (design 11, as the Mac's FloatingDial: a
 * 168 px disc, four sections around a 60 px hub that names the one under the pointer, 28 px icons,
 * the hovered section tinted, an empty one a dashed circle with a plus, sections that cannot take
 * a dragged picture faded and grey) in the panel's tokens (src/web/styles.css). It hit-tests the
 * pointer so clicks outside what it draws go through, reports presses (the main process moves the
 * window), and reads a dropped picture.
 */
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { isPictureType, offer, sectionAt } from "../../core/floating-ball.ts";
import { checkPicture, type DialItem, DIAL_DIAMETER, DIAMETER, HUB_DIAMETER, hubLabel, OPEN_DELAY_MS, onShape, type Point, SECTIONS, type Section } from "../../shared/floating-ball.ts";
import type { OverlayBridge } from "../../shared/overlay.ts";
import { spaceImage } from "../shell/bridge.ts";
import "../../../../../src/web/styles.css";
import "./overlay.css";
import "./ball.css";

declare global {
  interface Window {
    overlay: OverlayBridge;
  }
}

type Words = { label: string; addInSettings: string; sendTo: string; several: string; notAPicture: string; unreadable: string; tooLarge: string };
/** `size`: the window's width and height the state is for; `hide`: draw nothing and answer `ball.hidden` with it once that is on the screen (the window's bounds change next). */
type View = { open: boolean; center: Point; size: number; hide?: number; dragging: boolean; dark: boolean; lang: string; items: Record<Section, DialItem>; words: Words; space?: { id: string; url: string } };

const bridge = window.overlay;
/** How long the open dial takes to shrink away before the window becomes the ball's (ball.css `fb-close`). */
const CLOSE_MS = 120;
const query = new URLSearchParams(location.search);
const platform = query.get("platform") ?? "darwin";
const forward = platform !== "linux";
if (query.get("shot")) document.documentElement.classList.add("shot");

/** Degrees counterclockwise from the right, as core's ANGLE. */
const ANGLE: Record<Section, number> = { keep: 90, assistant: 0, todo: 270, design: 180 };
const OUTER = DIAL_DIAMETER / 2;
const INNER = HUB_DIAMETER / 2;
const rad = (d: number) => (d * Math.PI) / 180;
const at = (c: Point, deg: number, r: number) => ({ x: c.x + Math.cos(rad(deg)) * r, y: c.y - Math.sin(rad(deg)) * r });

function wedge(c: Point, a: number): string {
  const o1 = at(c, a + 45, OUTER), o2 = at(c, a - 45, OUTER), i2 = at(c, a - 45, INNER), i1 = at(c, a + 45, INNER);
  return `M${o1.x} ${o1.y} A${OUTER} ${OUTER} 0 0 1 ${o2.x} ${o2.y} L${i2.x} ${i2.y} A${INNER} ${INNER} 0 0 0 ${i1.x} ${i1.y} Z`;
}

function Ball() {
  const [v, setV] = useState<View | null>(null);
  const [highlight, setHighlight] = useState<Section | undefined>();
  const [hover, setHover] = useState(false);
  const [message, setMessage] = useState<string | undefined>();
  /**
   * What the state says is drawn ("shown"): not while the window's bounds change ("hidden"; the open
   * dial shrinks away first, "closing"), and only once the window has the size the state is for.
   */
  const [phase, setPhase] = useState<"shown" | "closing" | "hidden">("hidden");
  const view = useRef<View | null>(null);
  view.current = v;
  const pressed = useRef(false);
  const through = useRef<boolean | undefined>(undefined);
  const opening = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const shotHighlight = useRef(false);

  useEffect(() => {
    const off = bridge.on("ball.state", (p) => {
      const next = p as View;
      // The main process takes the pointer itself when the dial opens or closes (and then sends the
      // state): the next hit test is sent whatever it says, or a "through" the page sent before would
      // keep the ball taking every click at its corners.
      through.current = undefined;
      if (!next.open && !shotHighlight.current) setHighlight(undefined);
      setV(next);
    });
    const offShot = bridge.on("ball.shot", (p) => {
      shotHighlight.current = true;
      setHighlight((p as { highlight?: Section }).highlight);
    });
    void bridge.invoke("ball.ready");
    return () => {
      off();
      offShot();
    };
  }, []);
  // The window changes between the ball's and the dial's bounds with nothing drawn in it
  // (src/main/features/floating-ball.ts `reshape`): a picture drawn for one lands at the wrong place in the other.
  useEffect(() => {
    if (!v) return;
    let raf = 0;
    const hide = v.hide;
    if (hide !== undefined) {
      if (phase === "shown") return setPhase(v.open ? "closing" : "hidden");
      if (phase === "closing") {
        const t = setTimeout(() => setPhase("hidden"), CLOSE_MS);
        return () => clearTimeout(t);
      }
      // Two frames: the empty one has been handed to the system, not only laid out.
      raf = requestAnimationFrame(() => (raf = requestAnimationFrame(() => bridge.send("ball.hidden", hide))));
      return () => cancelAnimationFrame(raf);
    }
    if (phase === "shown") return;
    let frames = 0;
    const started = performance.now();
    const look = () => {
      frames = innerWidth === v.size && innerHeight === v.size ? frames + 1 : 0;
      // Two frames at the new size (the system shows the new bounds by then), or a window manager that gave another size: drawn after a moment anyway.
      if (frames >= 2 || performance.now() - started > 300) setPhase("shown");
      else raf = requestAnimationFrame(look);
    };
    raf = requestAnimationFrame(look);
    return () => cancelAnimationFrame(raf);
  }, [v, phase]);
  useEffect(() => {
    if (!v) return;
    document.documentElement.dataset.theme = v.dark ? "dark" : "light";
    document.documentElement.style.colorScheme = v.dark ? "dark" : "light";
    document.documentElement.lang = v.lang === "zh" ? "zh-CN" : "en";
  }, [v?.dark, v?.lang]);

  // The hit test: where nothing is drawn, the pointer goes through (macOS, Windows: forwarded moves).
  useEffect(() => {
    // `why` (the move or the pointer leaving) is only for the desktop self-test's record.
    const pass = (t: boolean, why: "move" | "leave") => {
      if (!forward || through.current === t) return;
      through.current = t;
      bridge.send("ball.pass", t, why);
    };
    const move = (e: MouseEvent) => {
      const s = view.current;
      if (!s) return;
      const p = { x: e.clientX, y: e.clientY };
      const on = onShape(p, s.open, s.center);
      if (pressed.current) {
        // A release the page missed (the window moved under the pointer) still ends the press.
        if (e.buttons === 0) release(e);
        return;
      }
      pass(!on, "move");
      setHover(on && !s.open);
      if (s.open) setHighlight(sectionAt(p, s.center));
      else if (on && !opening.current)
        opening.current = setTimeout(() => {
          opening.current = undefined;
          void bridge.invoke("ball.expand");
        }, OPEN_DELAY_MS);
      else if (!on && opening.current) {
        clearTimeout(opening.current);
        opening.current = undefined;
      }
    };
    // Out of the window: take the pointer again, so a picture dragged in from another app lands here.
    const leave = () => {
      setHover(false);
      if (opening.current) clearTimeout(opening.current);
      opening.current = undefined;
      if (!pressed.current) pass(false, "leave");
    };
    document.addEventListener("mousemove", move);
    document.documentElement.addEventListener("mouseleave", leave);
    return () => {
      document.removeEventListener("mousemove", move);
      document.documentElement.removeEventListener("mouseleave", leave);
    };
  }, []);

  const release = (e: { clientX: number; clientY: number }) => {
    if (!pressed.current) return;
    pressed.current = false;
    const s = view.current;
    const section = s?.open ? sectionAt({ x: e.clientX, y: e.clientY }, s.center) : undefined;
    void bridge.invoke("ball.release", section ?? null);
  };

  const down = (e: React.PointerEvent) => {
    const s = view.current;
    if (e.button !== 0 || !s || !onShape({ x: e.clientX, y: e.clientY }, s.open, s.center)) return;
    e.preventDefault();
    if (opening.current) clearTimeout(opening.current);
    opening.current = undefined;
    pressed.current = true;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    void bridge.invoke("ball.press");
  };

  const say = (text: string) => {
    setMessage(text);
    setTimeout(() => setMessage(undefined), 2400);
  };

  // A picture dragged in from another app: the dial opens; a section that cannot take it refuses it.
  const dragOffer = (e: React.DragEvent) => {
    const dt = e.dataTransfer;
    const files = [...dt.items].filter((i) => i.kind === "file").map((i) => i.type);
    return offer([...dt.types], files, isPictureType);
  };
  const dragOver = (e: React.DragEvent) => {
    const s = view.current;
    if (!s) return;
    const o = dragOffer(e);
    // A file's type may be unknown while dragging (Finder gives it only on drop): taken, checked then.
    const files = [...e.dataTransfer.items].filter((i) => i.kind === "file");
    const maybe = o !== "nothing" || (files.length === 1 && !files[0]!.type);
    e.preventDefault();
    if (!maybe) {
      e.dataTransfer.dropEffect = "none";
      return;
    }
    if (!s.open || !s.dragging) void bridge.invoke("ball.expand", true);
    const sec = s.open ? sectionAt({ x: e.clientX, y: e.clientY }, s.center) : undefined;
    setHighlight(sec);
    e.dataTransfer.dropEffect = sec && !s.items[sec].usable ? "none" : "copy";
  };
  const dragLeave = (e: React.DragEvent) => {
    if (e.clientX > 0 && e.clientY > 0 && e.clientX < innerWidth && e.clientY < innerHeight) return;
    setHighlight(undefined);
    bridge.send("ball.dragEnd");
  };
  const drop = async (e: React.DragEvent) => {
    e.preventDefault();
    const s = view.current;
    if (!s) return;
    const section = s.open ? sectionAt({ x: e.clientX, y: e.clientY }, s.center) : undefined;
    if (section && !s.items[section].usable) return bridge.send("ball.dragEnd");
    const files = [...e.dataTransfer.files];
    let image: { name: string; type: string; dataUrl: string } | undefined;
    if (files.length) {
      const verdict = checkPicture(files, isPictureType);
      if (verdict !== "ok") {
        bridge.send("ball.dragEnd");
        return say(verdict === "several" ? s.words.several : verdict === "too-large" ? s.words.tooLarge : s.words.notAPicture);
      }
      const f = files[0]!;
      image = await new Promise((res) => {
        const r = new FileReader();
        r.onload = () => res(typeof r.result === "string" ? { name: f.name, type: f.type, dataUrl: r.result } : undefined);
        r.onerror = () => res(undefined);
        r.readAsDataURL(f);
      });
    } else {
      // A picture as data (an image dragged out of a page): only a data URL can be read here.
      const uri = e.dataTransfer.getData("text/uri-list").split("\n")[0]?.trim() ?? "";
      if (/^data:image\//i.test(uri)) image = { name: "Image", type: uri.slice(5, uri.indexOf(";")), dataUrl: uri };
    }
    if (!image) {
      bridge.send("ball.dragEnd");
      return say(s.words.unreadable);
    }
    const r = (await bridge.invoke("ball.drop", section ?? null, image)) as { ok: boolean; reason?: string };
    if (!r.ok) say(s.words.unreadable);
  };

  if (!v) return null;
  const words = { addInSettings: v.words.addInSettings, sendTo: (name: string) => v.words.sendTo.replace("{name}", name) };
  const label = message ?? hubLabel(v.items, highlight, v.dragging, words);
  return (
    <div
      className={`fb ${v.open ? "fb-open" : ""}`}
      onPointerDown={down}
      onPointerUp={release}
      onContextMenu={(e) => {
        e.preventDefault();
        void bridge.invoke("ball.menu");
      }}
      onDragEnter={dragOver}
      onDragOver={dragOver}
      onDragLeave={dragLeave}
      onDrop={(e) => void drop(e)}
      aria-label={v.words.label}
    >
      {phase === "hidden" ? null : v.open ? <Dial v={v} highlight={highlight} label={label} closing={phase === "closing"} /> : <Closed center={v.center} hover={hover} />}
    </div>
  );
}

function Closed({ center, hover }: { center: Point; hover: boolean }) {
  return (
    <div className={`fb-ball${hover ? " fb-hover" : ""}`} style={{ left: center.x - DIAMETER / 2, top: center.y - DIAMETER / 2, width: DIAMETER, height: DIAMETER }}>
      <i>
        <img src="./logo.svg" alt="" draggable={false} />
      </i>
    </div>
  );
}

function Dial({ v, highlight, label, closing }: { v: View; highlight: Section | undefined; label: string | undefined; closing: boolean }) {
  const c = v.center;
  const usable = (s: Section) => v.items[s].usable;
  return (
    <div className={`fb-dial${closing ? " fb-closing" : ""}`} style={{ left: c.x - OUTER, top: c.y - OUTER, width: OUTER * 2, height: OUTER * 2 }}>
      <svg className="fb-disc" width={OUTER * 2} height={OUTER * 2} viewBox={`0 0 ${OUTER * 2} ${OUTER * 2}`} aria-hidden="true">
        <circle className="fb-rim" cx={OUTER} cy={OUTER} r={OUTER - 0.5} />
        {SECTIONS.map((s) => (
          <path key={s} className={`fb-wedge${highlight === s && (usable(s) || v.items[s].hidden) ? " fb-on" : ""}`} d={wedge({ x: OUTER, y: OUTER }, ANGLE[s])} />
        ))}
        {[45, 135, 225, 315].map((d) => {
          const a = at({ x: OUTER, y: OUTER }, d, INNER), b = at({ x: OUTER, y: OUTER }, d, OUTER - 1);
          return <line key={d} className="fb-sep" x1={a.x} y1={a.y} x2={b.x} y2={b.y} />;
        })}
      </svg>
      {SECTIONS.map((s) => {
        const p = at({ x: OUTER, y: OUTER }, ANGLE[s], (INNER + OUTER) / 2);
        return (
          <span key={s} className={`fb-icon${v.items[s].hidden ? " fb-empty" : usable(s) ? "" : " fb-off"}${highlight === s ? " fb-lit" : ""}`} style={{ left: p.x - 14, top: p.y - 14 }}>
            <Icon item={v.items[s]} section={s} space={v.space} />
          </span>
        );
      })}
      <div className="fb-hub" style={{ left: OUTER - INNER, top: OUTER - INNER, width: INNER * 2, height: INNER * 2 }}>
        {label ? <span className={label.length > 11 ? "fb-long" : ""}>{label}</span> : <img src="./logo.svg" alt="" draggable={false} />}
      </div>
    </div>
  );
}

/** The section's line symbols when the Space has no entry for it (the Mac's SF Symbols, drawn as the panel's 16 px icons). */
const SYMBOL: Record<Section, React.ReactNode> = {
  keep: <path d="M4.5 2.5H11.5V13.5L8 11L4.5 13.5Z" />,
  assistant: <path d="M8 2.2L9.3 6.7L13.8 8L9.3 9.3L8 13.8L6.7 9.3L2.2 8L6.7 6.7Z" />,
  todo: (
    <>
      <path d="M2.6 4.4L3.8 5.6L5.8 3.4M2.6 10.4L3.8 11.6L5.8 9.4" />
      <path d="M8 4.6H13.4M8 10.6H13.4" />
    </>
  ),
  design: (
    <>
      <path d="M8 2.2C4.6 2.2 2.2 4.6 2.2 7.8C2.2 10.8 4.6 13.6 7.2 13.6C8.4 13.6 8.6 12.6 8 11.8C7.4 11 7.8 10 9 10H10.8C12.6 10 13.8 8.8 13.8 7.2C13.8 4.4 11.2 2.2 8 2.2Z" />
      <circle cx="5.4" cy="6.4" r="0.6" fill="currentColor" />
      <circle cx="8.2" cy="4.8" r="0.6" fill="currentColor" />
      <circle cx="10.8" cy="6.4" r="0.6" fill="currentColor" />
    </>
  ),
};

function Icon({ item, section, space }: { item: DialItem; section: Section; space: View["space"] }) {
  if (item.hidden)
    return (
      <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
        <circle cx="14" cy="14" r="13.5" fill="none" stroke="currentColor" strokeDasharray="3 2.6" />
        <path d="M14 10.5V17.5M10.5 14H17.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  const src = item.icon && space ? spaceImage(space.id, space.url, item.icon) : undefined;
  if (src) return <img className={item.round ? "fb-round" : ""} src={src} alt="" draggable={false} />;
  if (item.icon && !/^(\/|\.|https?:)/i.test(item.icon)) return <b className={item.round ? "fb-round" : ""}>{item.icon}</b>;
  return (
    <svg className="fb-symbol" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {SYMBOL[section]}
    </svg>
  );
}

createRoot(document.getElementById("root")!).render(<Ball />);
