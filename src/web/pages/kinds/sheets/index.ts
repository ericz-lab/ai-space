/**
 * The sheets kind in the app's viewer: the workbook in a grid (grid.ts), each sheet a part. A
 * comment is on a cell or a range (an item anchor: key `<sheet>!<A1>`, its column and row names
 * in `data` to find it again when rows move) or on a whole sheet (the corner square).
 */
import { topRightInset } from "../../shared/insets.ts";
import { type Box, boxName, parseBox } from "../../../../space/pages/kinds/sheets/a1.ts";
import type { Workbook } from "../../../../space/pages/kinds/sheets/format.ts";
import type { Chip } from "../../types.ts";
import type { WebKind } from "../types.ts";
import { Grid } from "./grid.ts";
import type { AnchorData } from "./model.ts";
import { STRINGS } from "./strings.ts";

const ICON_GRID = '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9.5h18M3 15h18M9 4v16"/>';

export const sheets: WebKind = {
  id: "sheets",
  marker: "sheet.json",
  tag: "sheets.tag",
  icon: ICON_GRID,
  strings: STRINGS,
  mount(ctx) {
    const book = ctx.data as Workbook;
    const kept = (ctx.previous ?? {}) as { sheet?: string; scroll?: Record<string, { x: number; y: number }> };
    const found = new Map<string, Box | null>();
    /** Where a comment's cell or range is in this version (null: gone), found once per anchor. */
    const locate = (a: Chip): { sheet: string; box: Box } | null => {
      const sheet = a.part;
      if (!sheet || !grid.has(sheet) || !a.key) return null;
      const k = `${a.key}\u0000${JSON.stringify(a.data ?? null)}`;
      let box = found.get(k);
      if (box === undefined) {
        const data = a.data as AnchorData | undefined;
        box = data?.a ? grid.model(sheet)!.locate(data) : parseBox(a.key.slice(a.key.indexOf("!") + 1));
        found.set(k, box);
      }
      return box ? { sheet, box } : null;
    };
    const grid: Grid = new Grid({
      host: ctx.host,
      book,
      t: ctx.t,
      ...(kept.sheet ? { sheet: kept.sheet } : {}),
      ...(kept.scroll ? { scroll: kept.scroll } : {}),
      csvHref: (id) => ctx.publicUrl(`_k/csv/${id}.csv`),
      linkFor: (id, b) => `${ctx.site.url}#${id}${b ? `!${boxName(b)}` : ""}`,
      onView: () => ctx.events.changed(),
      onPress: () => ctx.events.press(),
      onEscape: () => ctx.events.escape(),
      onPick: (id, b, fx, fy) => {
        const m = grid.model(id)!;
        const a = m.anchor(b);
        ctx.events.pick({
          kind: "item", path: `/${m.sh.file}`, selector: "", part: id, partTitle: m.sh.title,
          key: a.key, label: a.label, detail: a.detail, data: a.data, x: fx, y: fy,
        });
      },
      onPickSheet: (id) => ctx.events.commentPart(id),
    });
    return {
      tipKey: "sheets.tip",
      part: (id) => {
        const sh = book.sheets.find((s) => s.id === id);
        const size = grid.size(id);
        return sh && size ? { id, title: sh.title, file: sh.file, w: size.w, h: size.h } : undefined;
      },
      track: () => {},
      rect: (a) => {
        if (a.kind === "part") {
          if (!a.part || !grid.has(a.part)) return null;
          return a.part === grid.sheetId ? grid.viewRect() : undefined;
        }
        if (a.kind !== "item") return null;
        const at = locate(a);
        if (!at) return null;
        return grid.rectOf(at.sheet, at.box) ?? undefined;
      },
      reveal: (a) => {
        if (a.kind === "part" && a.part && grid.has(a.part)) {
          if (grid.sheetId !== a.part) grid.show(a.part);
          return;
        }
        const at = locate(a);
        if (!at) return;
        if (grid.sheetId !== at.sheet) grid.show(at.sheet);
        grid.scrollTo(at.box, true);
        ctx.events.changed();
      },
      setCommenting: (on, accent) => grid.setCommenting(on, accent),
      // The toolbar runs along the top: docked pins start under it.
      insets: () => ({ top: topRightInset(ctx.host, ctx.host.querySelector(".sh-bar")) }),
      save: () => grid.save(),
      destroy: () => grid.destroy(),
    };
  },
};
