import type { WidgetInfo } from "../api.ts";
import { stored } from "../storage.ts";

// What a widget card does when it is touched (docs/app-spec.md#views-copy-and-actions). The rules
// that need no browser live in widget-rules.ts, the copy in clipboard.ts; the rest is here.

// ---------------------------------------------------------------- the chosen view, per widget

const VIEWS_KEY = "panel-widget-views";

function readViews(): Record<string, string> {
  const v = stored.getJson(VIEWS_KEY);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
}

/** The view the reader last chose on this widget, when it still has it; else its first. */
export function loadView(widgetId: string, ids: string[]): string | undefined {
  const saved = readViews()[widgetId];
  return saved && ids.includes(saved) ? saved : ids[0];
}

export function saveView(widgetId: string, viewId: string): void {
  stored.setJson(VIEWS_KEY, { ...readViews(), [widgetId]: viewId });
}

// ---------------------------------------------------------------- the two writes

export type WidgetAnswer = { ok: true; widget: WidgetInfo; message?: unknown } | { ok: false; error: string };

/** POST /api/widgets/:app/:name/action or /refresh; a network or HTTP failure is an `{ ok: false }`. */
export async function postWidget(w: Pick<WidgetInfo, "app" | "name">, what: "action" | "refresh", body?: { action: string; value?: string; done?: boolean }): Promise<WidgetAnswer> {
  try {
    const r = await fetch(`/api/widgets/${encodeURIComponent(w.app)}/${encodeURIComponent(w.name)}/${what}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    const j = (await r.json().catch(() => null)) as { ok?: boolean; error?: string; widget?: WidgetInfo; message?: unknown } | null;
    if (!j || j.ok !== true || !j.widget) return { ok: false, error: j?.error || `HTTP ${r.status}` };
    return { ok: true, widget: j.widget, ...(j.message !== undefined ? { message: j.message } : {}) };
  } catch (e) {
    return { ok: false, error: String((e as Error).message ?? e) };
  }
}
