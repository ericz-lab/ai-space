import { expect, test } from "bun:test";

test("in a pane too narrow for one row, the tools stand in rows that fit instead of scrolling out of sight", async () => {
  const css = await Bun.file(new URL("./whiteboard.css", import.meta.url)).text();
  const narrow = css.slice(css.lastIndexOf("@media (max-width: 520px)"));
  const [, columns, width] = /\.wb-strip \{ display: grid; grid-template-columns: repeat\((\d+), (\d+)px\)/.exec(narrow) ?? [];
  // The 2 px between the tools, the bar's 3 px of padding and 12 px beside it, in the narrowest pane.
  expect(Number(columns) * (Number(width) + 2) - 2 + 6 + 24).toBeLessThanOrEqual(280);
});
