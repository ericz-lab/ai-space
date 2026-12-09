/**
 * `--quick-order-shot=editor`'s sample marks (index.tsx, when the view says `sample`): on the mock
 * app of src/main/features/quick-order.ts `sampleScreen` (1800 × 1100 px, scale 2), a rectangle
 * round its button, an arrow to it, words in the run's language, two numbered markers and a mosaic
 * over its e-mail field, so the editor's look can be reviewed in a screenshot.
 */
import { DEFAULT_COLOR, type Doc, edit, emptyHistory, type NewShape, SIZES, type Size } from "../../shared/shot-editor.ts";

export function sampleDoc(lang: "en" | "zh", scale: number, measure: (text: string, size: number) => Size): Doc {
  const m = SIZES.m;
  const red = DEFAULT_COLOR;
  const text = lang === "zh" ? "按钮颜色改成和标题一致" : "Make this button match the title";
  const size = m.text * scale;
  const shapes: NewShape[] = [
    { kind: "rect", color: red, a: { x: 462, y: 632 }, b: { x: 718, y: 740 }, width: m.stroke * scale },
    { kind: "arrow", color: red, a: { x: 1080, y: 700 }, b: { x: 742, y: 688 }, width: m.stroke * scale },
    { kind: "text", color: red, at: { x: 1100, y: 664 }, text, size, box: measure(text, size) },
    { kind: "mosaic", color: red, a: { x: 480, y: 556 }, b: { x: 1100, y: 612 }, block: m.block * scale },
    { kind: "step", color: "#0a84ff", at: { x: 412, y: 156 }, radius: m.step * scale },
    { kind: "step", color: "#0a84ff", at: { x: 440, y: 686 }, radius: m.step * scale },
  ];
  return shapes.reduce((h, shape) => edit(h, { type: "add", shape }), emptyHistory()).doc;
}
