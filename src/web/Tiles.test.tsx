import { afterEach, expect, test } from "bun:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { translate } from "./messages.ts";
import { WidgetError } from "./Tiles.tsx";
import { postWidget } from "./widgets/widget-interact.ts";

const en = (k: Parameters<typeof translate>[1], v?: Parameters<typeof translate>[2]) => translate("en", k, v);
const zh = (k: Parameters<typeof translate>[1], v?: Parameters<typeof translate>[2]) => translate("zh", k, v);

/** The button WidgetError draws, found in its element tree (no DOM needed). */
function buttonOf(el: ReactElement): ReactElement<{ onClick: () => void; disabled?: boolean }> | undefined {
  const kids = (el.props as { children?: unknown }).children;
  for (const k of [kids].flat()) if (k && typeof k === "object" && (k as ReactElement).type === "button") return k as ReactElement<{ onClick: () => void }>;
  return undefined;
}

test("a failed widget: the error line with a Reload button, in both languages; no button without onReload", () => {
  const noop = () => {};
  expect(renderToStaticMarkup(h(WidgetError, { t: en, error: "HTTP 404", onReload: noop }))).toBe(
    '<p class="widget-err" role="alert"><span>Couldn&#x27;t load this: HTTP 404</span><button type="button" class="linkbtn widget-reload">Reload</button></p>',
  );
  expect(renderToStaticMarkup(h(WidgetError, { t: zh, error: "HTTP 404", onReload: noop }))).toContain(">重新加载</button>");
  expect(renderToStaticMarkup(h(WidgetError, { t: en, error: "HTTP 404" }))).toBe('<p class="widget-err" role="alert"><span>Couldn&#x27;t load this: HTTP 404</span></p>');
});

test("while the widget reloads, the button is busy and disabled and says so", () => {
  const html = renderToStaticMarkup(h(WidgetError, { t: en, error: "HTTP 404", reloading: true, onReload: () => {} }));
  expect(html).toContain('<button type="button" class="linkbtn widget-reload" disabled="" aria-busy="true"><span class="spin sm" aria-hidden="true"></span>Reloading…</button>');
});

test("clicking Reload calls the load again, once per click", () => {
  let loads = 0;
  const btn = buttonOf(WidgetError({ t: en, error: "HTTP 404", onReload: () => loads++ }));
  expect(btn).toBeDefined();
  btn!.props.onClick();
  btn!.props.onClick();
  expect(loads).toBe(2);
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("the reload reads that one widget again: POST its /refresh, and the answer is the card to show (content or the error again)", async () => {
  const calls: string[] = [];
  let answer: unknown = { ok: true, widget: { id: "ai-usage/summary", app: "ai-usage", name: "summary", ok: true, items: [{ text: "42 calls" }] } };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method} ${url}`);
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const w = { app: "ai-usage", name: "summary" };
  const ok = await postWidget(w, "refresh");
  expect(calls).toEqual(["POST /api/widgets/ai-usage/summary/refresh"]);
  expect(ok).toMatchObject({ ok: true, widget: { ok: true, items: [{ text: "42 calls" }] } });
  answer = { ok: true, widget: { id: "ai-usage/summary", app: "ai-usage", name: "summary", ok: false, error: "HTTP 404" } };
  expect(await postWidget(w, "refresh")).toMatchObject({ ok: true, widget: { ok: false, error: "HTTP 404" } });
  expect(calls).toHaveLength(2);
});
