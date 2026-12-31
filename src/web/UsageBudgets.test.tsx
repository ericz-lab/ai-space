import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { translate } from "./messages.ts";
import { Budgets, freeScopes, limitLines } from "./UsageBudgets.tsx";

const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate("en", key, vars);
const zh = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate("zh", key, vars);
const NOW = Date.parse("2026-12-09T01:00:00Z");

test("a runtime's rest now and its last limit, in words", () => {
  const resting = limitLines({ limitedUntil: "2026-12-09T01:30:00Z", restKind: "quota", restSaid: true, lastLimit: { kind: "quota", at: "2026-12-09T00:59:00Z", until: "2026-12-09T01:30:00Z", said: true } }, "en", t, NOW);
  expect(resting.resting).toBe(true);
  expect(resting.now).toStartWith("resting until ");
  expect(resting.now).toContain("quota used up");
  expect(resting.now).toContain("(the runtime named this time)");
  expect(resting.last).toStartWith("last limit: quota used up, ");
  // A rest that has ended reads as ready; the last limit stays.
  const ready = limitLines({ limitedUntil: "2026-12-09T00:30:00Z", lastLimit: { kind: "rate", at: "2026-12-08T23:00:00Z", until: "2026-12-08T23:01:00Z" } }, "zh", zh, NOW);
  expect(ready).toMatchObject({ resting: false, now: "可用" });
  expect(ready.last).toStartWith("上次限额：被限速，");
  expect(limitLines({}, "en", t, NOW)).toEqual({ resting: false, now: "ready" });
});

test("the budgets section renders its heading and the add button before its data arrives", () => {
  const html = renderToStaticMarkup(<Budgets apps={[{ id: "notes", title: "Notes" }]} />);
  expect(html).toContain("Daily budgets");
  expect(html).toContain("Add budget");
});

test("a new budget is offered only where there is none, and not before that is known", () => {
  const apps = [{ id: "notes", title: "Notes" }, { id: "todo", title: "Todo" }];
  expect(freeScopes([], apps)).toEqual(["", "notes", "todo"]);
  expect(freeScopes([{}, { app: "notes" }], apps)).toEqual(["todo"]);
  expect(freeScopes([{}, { app: "notes" }, { app: "todo" }], apps)).toEqual([]);
  expect(renderToStaticMarkup(<Budgets apps={null} />)).toMatch(/budgets-add"[^>]*disabled/);
});
