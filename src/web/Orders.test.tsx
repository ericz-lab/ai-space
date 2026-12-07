import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LangContext } from "./i18n.ts";
import { translate } from "./messages.ts";
import Orders, { OrderBox } from "./Orders.tsx";

const inLang = (lang: "en" | "zh", node: React.ReactNode) => renderToStaticMarkup(<LangContext.Provider value={lang}>{node}</LangContext.Provider>);

test("the order box and the window's icon buttons have names, not only a placeholder or a glyph", () => {
  const html = inLang("en", <Orders open onClose={() => {}} />);
  expect(html).toMatch(/<textarea[^>]*aria-label="New order"/);
  expect(html).toMatch(/<button[^>]*aria-label="Close"[^>]*>✕<\/button>/);
  expect(html).toMatch(/<button[^>]*aria-label="Attach a screenshot"[^>]*>📎<\/button>/);
  expect(inLang("zh", <Orders open onClose={() => {}} />)).toMatch(/<textarea[^>]*aria-label="新口谕"/);
});

test("the box inside a topic is named as a follow-up, apart from a new order", () => {
  for (const lang of ["en", "zh"] as const) {
    const label = translate(lang, "orders.followUpLabel");
    expect(label).not.toBe(translate(lang, "orders.newOrder"));
    const html = inLang(lang, <OrderBox label={label} placeholder={translate(lang, "orders.followUp")} topic={7} onSent={() => {}} />);
    expect(html).toContain(`aria-label="${label}"`);
  }
});
