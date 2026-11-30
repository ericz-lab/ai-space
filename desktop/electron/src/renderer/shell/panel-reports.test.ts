import { expect, test } from "bun:test";

// The module reads the window's bridge when it loads; none is needed for its pure parts.
(globalThis as { window?: unknown }).window ??= { space: {}, addEventListener() {} };
const { cleanPages } = await import("./panel-reports.ts");

test("the built-in pages a panel says are open are taken bounded and typed", () => {
  expect(cleanPages("nope")).toEqual([]);
  expect(cleanPages([{ id: "builtin:inbox", title: "Inbox", href: "/?page=inbox" }, { id: "builtin:inbox" }, { id: "x" }, { id: "builtin:store", href: "https://a" }])).toEqual([
    { id: "builtin:inbox", title: "Inbox", href: "/?page=inbox" },
    { id: "builtin:store", title: "", href: "" },
  ]);
});
