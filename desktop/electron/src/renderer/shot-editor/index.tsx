/**
 * Quick Order's screenshot editor (src/main/shot-editor.ts): the screenshot on a canvas, a toolbar of
 * tools (select, rectangle, ellipse, arrow, line, pen, marker, text, mosaic, numbered step, crop),
 * colours and sizes, Undo and Redo, and the actions: Send to Orders (to the box), Copy, Save…,
 * Cancel. The client's own page, in the web panel's tokens and buttons (src/web/styles.css) and the
 * client's words (src/shared/strings/shot-editor.ts), following the theme and language the main
 * process sends (`ShotEditorView`). The rules are src/shared/shot-editor.ts; one paint function
 * (paint.ts) draws the view and the flattened picture.
 *
 * Words are typed in a real field over the picture (an input method works in it); keys act only
 * when nothing is being typed and no input method composes. The marks live here, kept while the
 * window is hidden; a new picture (a new session) starts over.
 */
import "../../../../../src/web/styles.css";
import "./shot-editor.css";
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { type Key, t as clientT, type Vars } from "../../shared/i18n.ts";
import type { Rect } from "../../shared/quick-order.ts";
import {
  COLORS,
  constrain,
  cropOf,
  DEFAULT_COLOR,
  DEFAULT_SIZE,
  DEFAULT_TOOL,
  type Doc,
  type EditorPicture,
  type Edit,
  edit,
  emptyHistory,
  fitScale,
  type History,
  hitTest,
  moveShape,
  type NewShape,
  type Pt,
  SIZE_IDS,
  SIZES,
  type Shape,
  type ShotEditorBridge,
  type ShotEditorView,
  type Size,
  type SizeId,
  TEXT_LINE,
  TOOLS,
  type Tool,
  textFont,
  tiny,
  toolForKey,
  visibleRect,
} from "../../shared/shot-editor.ts";
import { Close, Copy, Redo, Save, Send, TOOL_ICONS, Trash, Undo } from "./icons.tsx";
import { paint } from "./paint.ts";
import { sampleDoc } from "./sample.ts";

declare global {
  interface Window {
    shotEditor: ShotEditorBridge;
  }
}

const bridge = window.shotEditor;

type Pic = { session: number; img: HTMLImageElement; width: number; height: number; scale: number };
/** Words being typed: where, how, and the shape they replace when an existing one is edited again. */
type Typing = { at: Pt; text: string; size: number; color: string; id?: number };
type Drag = { kind: "draw"; shape: Shape } | { kind: "move"; id: number; start: Pt; dx: number; dy: number } | { kind: "crop"; a: Pt; b: Pt };

const TOOL_LABEL: Record<Tool, Key> = {
  select: "shotEditorSelect",
  rect: "shotEditorRect",
  ellipse: "shotEditorEllipse",
  arrow: "shotEditorArrow",
  line: "shotEditorLine",
  pen: "shotEditorPen",
  marker: "shotEditorMarker",
  text: "shotEditorText",
  mosaic: "shotEditorMosaic",
  step: "shotEditorStep",
  crop: "shotEditorCrop",
};
const COLOR_LABEL: Record<(typeof COLORS)[number], Key> = {
  "#ff3b30": "shotEditorRed",
  "#ff9500": "shotEditorOrange",
  "#ffcc00": "shotEditorYellow",
  "#34c759": "shotEditorGreen",
  "#0a84ff": "shotEditorBlue",
  "#af52de": "shotEditorPurple",
  "#111111": "shotEditorBlack",
  "#ffffff": "shotEditorWhite",
};
const SIZE_LABEL: Record<SizeId, Key> = { s: "shotEditorSizeS", m: "shotEditorSizeM", l: "shotEditorSizeL" };
/** Tools whose shapes Shift squares or turns to 45°. */
const SHIFTED = new Set<Tool>(["rect", "ellipse", "arrow", "line", "mosaic", "crop"]);

let measurer: CanvasRenderingContext2D | null = null;
/** The box of typed words at a size, as paint.ts draws them. */
function measure(text: string, size: number): Size {
  measurer ??= document.createElement("canvas").getContext("2d");
  const lines = text.split("\n");
  if (!measurer) return { width: size * Math.max(...lines.map((l) => l.length)), height: lines.length * size * TEXT_LINE };
  measurer.font = textFont(size);
  return { width: Math.ceil(Math.max(...lines.map((l) => measurer!.measureText(l).width))), height: Math.ceil(lines.length * size * TEXT_LINE) };
}

/** The flattened picture: the visible part at its natural size, every mark drawn, as PNG bytes. */
async function flatten(pic: Pic, doc: Doc): Promise<Uint8Array | null> {
  const v = visibleRect(pic, doc.crop);
  const c = document.createElement("canvas");
  c.width = v.width;
  c.height = v.height;
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  paint(ctx, { picture: pic.img, size: pic, shapes: doc.shapes, view: v, scale: 1 });
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

function Editor() {
  const [view, setView] = useState<ShotEditorView | null>(null);
  const [pic, setPic] = useState<Pic | null>(null);
  const [hist, setHist] = useState<History>(emptyHistory);
  const [tool, setTool] = useState<Tool>(DEFAULT_TOOL);
  const [color, setColor] = useState<string>(DEFAULT_COLOR);
  const [size, setSize] = useState<SizeId>(DEFAULT_SIZE);
  const [selected, setSelected] = useState<number | null>(null);
  const [typing, setTyping] = useState<Typing | null>(null);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<Size>({ width: 0, height: 0 });
  const [, setTick] = useState(0);
  const canvas = useRef<HTMLCanvasElement>(null);
  const stageEl = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const drag = useRef<Drag | null>(null);
  const sampled = useRef(-1);
  // The latest state for handlers that outlive a render (keys, the text field's blur).
  const live = useRef({ hist, typing, pic, busy, selected });
  live.current = { hist, typing, pic, busy, selected };

  // Kept in step at once, so an action right after a change (Enter after a drag) flattens what is drawn.
  const dispatch = useCallback((e: Edit) => {
    const next = edit(live.current.hist, e);
    live.current.hist = next;
    setHist(next);
  }, []);

  // What the main process sends: the view (theme, language, a new showing), the picture (a new session).
  useEffect(() => bridge.onView(setView), []);
  useEffect(() => {
    let alive = true;
    let url = "";
    bridge.onPicture((p: EditorPicture | null) => {
      if (url) URL.revokeObjectURL(url);
      url = "";
      if (!p) {
        setPic(null);
        setHist(emptyHistory());
        setTyping(null);
        setSelected(null);
        delete document.body.dataset.ready;
        return;
      }
      url = URL.createObjectURL(new Blob([p.data as Uint8Array<ArrayBuffer>], { type: p.type }));
      const img = new Image();
      img.src = url;
      void img.decode().then(
        () => {
          if (!alive) return;
          setPic({ session: p.session, img, width: p.width || img.naturalWidth, height: p.height || img.naturalHeight, scale: p.scale > 0 ? p.scale : 1 });
          setHist(emptyHistory());
          setTyping(null);
          setSelected(null);
          setTool(DEFAULT_TOOL);
          setBusy(false);
          drag.current = null;
        },
        () => console.error("shot editor: the picture could not be read"),
      );
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!view) return;
    const root = document.documentElement;
    root.dataset.theme = view.dark ? "dark" : "light";
    root.style.colorScheme = view.dark ? "dark" : "light";
    root.dataset.platform = view.platform;
    root.lang = view.lang === "zh" ? "zh-CN" : "en";
    document.title = clientT(view.lang, "shotEditor");
  }, [view]);
  // Each showing: ready for another action, the keyboard on the page.
  useEffect(() => {
    setBusy(false);
    window.focus();
  }, [view?.focus]);
  // A developer screenshot: the sample marks, once per picture.
  useEffect(() => {
    if (!view?.sample || !pic || sampled.current === pic.session) return;
    sampled.current = pic.session;
    setHist(edit(emptyHistory(), { type: "reset", doc: sampleDoc(view.lang, pic.scale, measure) }));
    setSelected(null);
  }, [view?.sample, view?.lang, pic]);
  // What a drive reads: the picture ready, how many marks.
  useEffect(() => {
    if (pic) document.body.dataset.ready = String(pic.session);
  }, [pic]);
  useEffect(() => {
    document.body.dataset.shapes = String(hist.doc.shapes.length);
  }, [hist]);

  // The stage's size inside its margin, for the picture's fit (the stage is there once the first view came).
  useLayoutEffect(() => {
    const el = stageEl.current;
    if (!el) return;
    const measureStage = () => {
      const cs = getComputedStyle(el);
      const padX = Number.parseFloat(cs.paddingLeft) + Number.parseFloat(cs.paddingRight);
      const padY = Number.parseFloat(cs.paddingTop) + Number.parseFloat(cs.paddingBottom);
      setStage({ width: Math.max(0, el.clientWidth - padX), height: Math.max(0, el.clientHeight - padY) });
    };
    const ro = new ResizeObserver(measureStage);
    ro.observe(el);
    measureStage();
    return () => ro.disconnect();
  }, [view === null]);

  const shown = pic ? visibleRect(pic, hist.doc.crop) : { x: 0, y: 0, width: 1, height: 1 };
  /** CSS px per picture pixel on the page. */
  const k = pic ? fitScale(stage, shown, pic.scale) : 1;
  const cssW = Math.max(1, Math.round(shown.width * k));
  const cssH = Math.max(1, Math.round(shown.height * k));

  const repaint = useCallback(() => {
    const c = canvas.current;
    const { pic: p, hist: h, selected: sel, typing: ty } = live.current;
    if (!c || !p) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const v = visibleRect(p, h.doc.crop);
    const d = drag.current;
    let shapes: readonly Shape[] = h.doc.shapes;
    if (d?.kind === "move") shapes = shapes.map((s) => (s.id === d.id ? moveShape(s, d.dx, d.dy) : s));
    paint(ctx, {
      picture: p.img,
      size: p,
      shapes,
      view: v,
      scale: c.width / v.width,
      draft: d?.kind === "draw" ? d.shape : null,
      hide: ty?.id ?? null,
      selected: sel,
      crop: d?.kind === "crop" ? normCrop(d, p, h.doc.crop) : null,
    });
  }, []);

  // The canvas's backing store at the display's pixel ratio (sharp on HiDPI), painted after each change.
  useLayoutEffect(() => {
    const c = canvas.current;
    if (!c || !pic) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    repaint();
  });

  // ------------------------------------------------------------ words

  /** The words typed become a shape (or replace the one edited, or remove it when emptied); the new history. */
  const commitText = useCallback((): History => {
    const { typing: ty, hist: h } = live.current;
    if (!ty) return h;
    live.current.typing = null;
    setTyping(null);
    const text = ty.text.replace(/\s+$/, "");
    let next = h;
    if (ty.id != null) {
      const old = h.doc.shapes.find((s) => s.id === ty.id);
      if (old?.kind === "text") next = text.trim() ? edit(h, { type: "replace", shape: { ...old, text, color: ty.color, size: ty.size, box: measure(text, ty.size) } }) : edit(h, { type: "remove", id: ty.id });
    } else if (text.trim()) next = edit(h, { type: "add", shape: { kind: "text", color: ty.color, at: ty.at, text, size: ty.size, box: measure(text, ty.size) } });
    live.current.hist = next;
    setHist(next);
    return next;
  }, []);

  const startTyping = useCallback((ty: Typing) => {
    setSelected(null);
    setTyping(ty);
    live.current.typing = ty;
    requestAnimationFrame(() => field.current?.focus());
  }, []);

  // ------------------------------------------------------------ actions

  const act = useCallback(
    async (what: "send" | "copy" | "save") => {
      const { pic: p, busy: b } = live.current;
      if (!p || b) return;
      const h = commitText();
      setBusy(true);
      live.current.busy = true;
      const png = await flatten(p, h.doc);
      if (!png) {
        setBusy(false);
        return;
      }
      bridge[what](png);
    },
    [commitText],
  );

  const pickTool = useCallback(
    (next: Tool) => {
      if (live.current.typing) commitText();
      setTool(next);
      if (next !== "select") setSelected(null);
    },
    [commitText],
  );

  const removeSelected = useCallback(() => {
    const sel = live.current.selected;
    if (sel == null) return;
    dispatch({ type: "remove", id: sel });
    setSelected(null);
  }, [dispatch]);

  // Keys, when nothing is being typed and no input method composes.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT")) return;
      // A toolbar button reached with Tab takes its own Enter and Space.
      if (target?.tagName === "BUTTON" && (e.key === "Enter" || e.key === " ")) return;
      const mac = document.documentElement.dataset.platform === "darwin";
      const mod = mac ? e.metaKey : e.ctrlKey;
      const ch = e.key.toLowerCase();
      const done = () => e.preventDefault();
      if (mod && ch === "z") {
        done();
        dispatch({ type: e.shiftKey ? "redo" : "undo" });
      } else if (mod && ch === "y" && !mac) {
        done();
        dispatch({ type: "redo" });
      } else if (mod && ch === "c") {
        done();
        void act("copy");
      } else if (mod && ch === "s") {
        done();
        void act("save");
      } else if (e.key === "Enter") {
        done();
        void act("send");
      } else if (e.key === "Escape") {
        done();
        if (drag.current) {
          drag.current = null;
          setTick((n) => n + 1);
        } else if (!live.current.busy) bridge.cancel();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        done();
        removeSelected();
      } else if (!mod && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const next = toolForKey(e.key);
        if (next) {
          done();
          pickTool(next);
        }
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [act, dispatch, pickTool, removeSelected]);

  // ------------------------------------------------------------ the pointer

  const toPic = (e: { clientX: number; clientY: number }): Pt => {
    const c = canvas.current!;
    const r = c.getBoundingClientRect();
    return { x: shown.x + ((e.clientX - r.left) / Math.max(1, r.width)) * shown.width, y: shown.y + ((e.clientY - r.top) / Math.max(1, r.height)) * shown.height };
  };
  const unit = pic?.scale ?? 1;
  const style = SIZES[size];
  /** Six CSS px of reach around a mark, in picture pixels. */
  const tolerance = 6 / k;

  const textAt = (p: Pt) => {
    const hit = hitTest(hist.doc.shapes, p, tolerance);
    return hit?.kind === "text" ? hit : undefined;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || !pic) return;
    // A click elsewhere ends the words being typed, and does nothing else.
    if (typing) {
      e.preventDefault();
      commitText();
      return;
    }
    const p = toPic(e);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // A pointer the page did not see go down (a synthetic one): nothing to capture.
    }
    const base = { id: 0, color };
    switch (tool) {
      case "select": {
        const hit = hitTest(hist.doc.shapes, p, tolerance);
        setSelected(hit?.id ?? null);
        if (hit) drag.current = { kind: "move", id: hit.id, start: p, dx: 0, dy: 0 };
        break;
      }
      case "text": {
        e.preventDefault();
        const hit = textAt(p);
        if (hit) startTyping({ at: hit.at, text: hit.text, size: hit.size, color: hit.color, id: hit.id });
        else startTyping({ at: p, text: "", size: style.text * unit, color });
        break;
      }
      case "step":
        dispatch({ type: "add", shape: { kind: "step", color, at: p, radius: style.step * unit } });
        break;
      case "pen":
        drag.current = { kind: "draw", shape: { ...base, kind: "pen", points: [p], width: style.stroke * unit } };
        break;
      case "marker":
        drag.current = { kind: "draw", shape: { ...base, kind: "marker", points: [p], width: style.marker * unit } };
        break;
      case "mosaic":
        drag.current = { kind: "draw", shape: { ...base, kind: "mosaic", a: p, b: p, block: style.block * unit } };
        break;
      case "crop":
        drag.current = { kind: "crop", a: p, b: p };
        break;
      default:
        drag.current = { kind: "draw", shape: { ...base, kind: tool, a: p, b: p, width: style.stroke * unit } };
    }
    repaint();
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    if (!d || !pic) return;
    const p = toPic(e);
    if (d.kind === "move") {
      d.dx = Math.round(p.x - d.start.x);
      d.dy = Math.round(p.y - d.start.y);
    } else if (d.kind === "crop") d.b = e.shiftKey ? constrain("crop", d.a, p) : p;
    else {
      const s = d.shape;
      if (s.kind === "pen" || s.kind === "marker") {
        const last = s.points[s.points.length - 1];
        if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= 1.5 / k) s.points = [...s.points, p];
      } else if ("b" in s) s.b = e.shiftKey && SHIFTED.has(tool) ? constrain(tool, s.a, p) : p;
    }
    repaint();
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d || !pic) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Not captured: nothing to release.
    }
    if (d.kind === "move") dispatch({ type: "move", id: d.id, dx: d.dx, dy: d.dy });
    else if (d.kind === "crop") {
      const rect = normCrop(d, pic, hist.doc.crop);
      if (rect) {
        dispatch({ type: "crop", rect });
        setSelected(null);
      }
    } else {
      const { id: _id, ...shape } = d.shape;
      if (!tiny(shape as NewShape)) dispatch({ type: "add", shape: shape as NewShape });
    }
    setTick((n) => n + 1);
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!pic || typing) return;
    const hit = textAt(toPic(e));
    if (hit) startTyping({ at: hit.at, text: hit.text, size: hit.size, color: hit.color, id: hit.id });
  };

  if (!view) return <div className="se-card" />;
  const t = (key: Key, vars: Vars = {}) => clientT(view.lang, key, vars);
  const mac = view.platform === "darwin";
  const keyText = (k: string, shift = false) => (mac ? `${shift ? "⇧" : ""}⌘${k}` : `Ctrl+${shift ? "Shift+" : ""}${k}`);
  const canUndo = hist.past.length > 0;
  const canRedo = hist.future.length > 0;
  /** Toolbar buttons keep the keyboard where it is (the words being typed stay in their field). */
  const keep = (e: React.MouseEvent) => e.preventDefault();
  const typingStyle: CSSProperties | undefined = typing
    ? {
        left: (typing.at.x - shown.x) * k,
        top: (typing.at.y - shown.y) * k,
        fontSize: `${typing.size * k}px`,
        color: typing.color,
        caretColor: typing.color,
      }
    : undefined;

  return (
    <div className={`se-card${busy ? " busy" : ""}`} role="dialog" aria-label={t("shotEditor")}>
      <header className="se-bar">
        <div className="se-row">
          <div className="se-group" role="toolbar" aria-label={t("shotEditorTools")}>
            {TOOLS.map(({ id, key }) => {
              const Icon = TOOL_ICONS[id];
              const tip = `${t(TOOL_LABEL[id])} (${key.toUpperCase()})${SHIFTED.has(id) && id !== "crop" ? ` · ${t("shotEditorShiftHint")}` : ""}`;
              return (
                <button key={id} className={`se-btn se-tool${tool === id ? " on" : ""}`} data-tool={id} title={tip} aria-label={t(TOOL_LABEL[id])} aria-pressed={tool === id} onMouseDown={keep} onClick={() => pickTool(id)}>
                  <Icon />
                </button>
              );
            })}
          </div>
          <span className="se-sep" />
          <div className="se-group">
            <button className="se-btn" title={`${t("shotEditorUndo")} (${keyText("Z")})`} aria-label={t("shotEditorUndo")} disabled={!canUndo} onMouseDown={keep} onClick={() => dispatch({ type: "undo" })}>
              <Undo />
            </button>
            <button className="se-btn" title={`${t("shotEditorRedo")} (${keyText("Z", true)})`} aria-label={t("shotEditorRedo")} disabled={!canRedo} onMouseDown={keep} onClick={() => dispatch({ type: "redo" })}>
              <Redo />
            </button>
            <button className="se-btn" title={`${t("shotEditorDelete")} (${mac ? "⌫" : "Delete"})`} aria-label={t("shotEditorDelete")} disabled={selected == null} onMouseDown={keep} onClick={removeSelected}>
              <Trash />
            </button>
          </div>
          <span className="se-fill" />
          <button className="se-btn se-x" title={`${t("shotEditorCancel")} (Esc)`} aria-label={t("shotEditorCancel")} onMouseDown={keep} onClick={() => !busy && bridge.cancel()}>
            <Close />
          </button>
        </div>
        <div className="se-row">
          <div className="se-group" role="radiogroup" aria-label={t("shotEditorColor")}>
            {COLORS.map((c) => (
              <button
                key={c}
                className={`se-swatch${(typing?.color ?? color) === c ? " on" : ""}`}
                style={{ "--swatch": c } as CSSProperties}
                title={t(COLOR_LABEL[c])}
                aria-label={t(COLOR_LABEL[c])}
                role="radio"
                aria-checked={(typing?.color ?? color) === c}
                onMouseDown={keep}
                onClick={() => {
                  setColor(c);
                  if (typing) setTyping({ ...typing, color: c });
                }}
              />
            ))}
          </div>
          <span className="se-sep" />
          <div className="se-group" role="radiogroup" aria-label={t("shotEditorSize")}>
            {SIZE_IDS.map((s) => (
              <button
                key={s}
                className={`se-btn se-size${size === s ? " on" : ""}`}
                data-size={s}
                title={t(SIZE_LABEL[s])}
                aria-label={t(SIZE_LABEL[s])}
                role="radio"
                aria-checked={size === s}
                onMouseDown={keep}
                onClick={() => {
                  setSize(s);
                  if (typing) setTyping({ ...typing, size: SIZES[s].text * unit });
                }}
              >
                <i />
              </button>
            ))}
          </div>
          <span className="se-fill" />
          <button className="btn2 sm ghost se-act" title={`${t("shotEditorSave")} (${keyText("S")})`} disabled={busy || !pic} onMouseDown={keep} onClick={() => void act("save")}>
            <Save />
            {t("shotEditorSave")}
          </button>
          <button className="btn2 sm ghost se-act" title={`${t("shotEditorCopy")} (${keyText("C")})`} disabled={busy || !pic} onMouseDown={keep} onClick={() => void act("copy")}>
            <Copy />
            {t("shotEditorCopy")}
          </button>
          <button className="btn2 sm primary se-act se-send" title={`${t("shotEditorSend")} (${mac ? "↩" : "Enter"})`} disabled={busy || !pic} onMouseDown={keep} onClick={() => void act("send")}>
            <Send />
            {t("shotEditorSend")}
          </button>
        </div>
      </header>
      <div className="se-stage" ref={stageEl}>
        {pic && (
          <div className="se-frame" style={{ width: cssW, height: cssH }}>
            <canvas
              ref={canvas}
              className={`se-canvas tool-${tool}`}
              style={{ width: cssW, height: cssH }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={() => {
                drag.current = null;
                setTick((n) => n + 1);
              }}
              onDoubleClick={onDoubleClick}
            />
            {typing && (
              <textarea
                ref={field}
                className="se-text"
                style={typingStyle}
                value={typing.text}
                wrap="off"
                spellCheck={false}
                rows={1}
                placeholder={" "}
                aria-label={t("shotEditorText")}
                title={t("shotEditorTextHint", { key: keyText("↩") })}
                onChange={(e) => {
                  const next = { ...typing, text: e.target.value };
                  live.current.typing = next;
                  setTyping(next);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  const mod = mac ? e.metaKey : e.ctrlKey;
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    live.current.typing = null;
                    setTyping(null);
                  } else if (e.key === "Enter" && mod) {
                    e.preventDefault();
                    e.stopPropagation();
                    commitText();
                  }
                }}
                onBlur={() => {
                  if (live.current.typing) commitText();
                }}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** The crop a drag makes, or null (too small); within the picture and the crop already made. */
function normCrop(d: { a: Pt; b: Pt }, pic: Size, crop: Rect | null): Rect | null {
  return cropOf(d.a, d.b, pic, crop);
}

createRoot(document.getElementById("root")!).render(<Editor />);
