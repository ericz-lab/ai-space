import { expect, test } from "bun:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PersonMessage } from "./develop/transcript/Turn.tsx";
import { LangContext } from "./i18n.ts";

const render = (el: ReactElement, lang: "en" | "zh" = "en") => renderToStaticMarkup(h(LangContext.Provider, { value: lang }, el));
const message = (text: string, lang?: "en" | "zh") => render(h(PersonMessage, { text }), lang);

test("a very long message of the person's is folded, all its words still on the page", () => {
  for (const text of ["a line\n".repeat(41), "word ".repeat(600), "字".repeat(1400), "x".repeat(200_000)]) {
    const html = message(text);
    expect(html).toContain('class="long-words folded"');
    expect(html).toContain('aria-expanded="false">Show all</button>');
    expect(html).toContain(text);
  }
  expect(message("a line\n".repeat(41), "zh")).toContain(">展开</button>");
});

test("one that a wide column shows whole in the folded height, or a phone in 40 lines, is not", () => {
  for (const text of ["Hello", "", "a line\n".repeat(39), "word ".repeat(400), "字".repeat(1000)]) expect(message(text)).not.toContain("long-words");
});
