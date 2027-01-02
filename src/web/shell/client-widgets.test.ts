import { expect, test } from "bun:test";
import { widgetLink } from "./client-widgets.ts";

test("the app's link names the widget whole, a peer's too, and its id cannot add to the link", () => {
  expect(widgetLink("space/made-3f9a12cd34ef")).toBe("aispace://widget?id=space%2Fmade-3f9a12cd34ef");
  expect(new URL(widgetLink("mac/notes/a&b=1#c")).searchParams.get("id")).toBe("mac/notes/a&b=1#c");
});
