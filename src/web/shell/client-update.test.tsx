import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LangContext } from "../i18n.ts";
import { atRisk, onLeaving, saveAll, wouldLose } from "../leaving.ts";
import { filesIn, isNewer } from "./build-watch.ts";
import { Pill, pillSays } from "./UpdatePill.tsx";

test("a newer page is one of other files; a page without any says nothing", () => {
  const html = (js: string) => `<link rel="stylesheet" crossorigin href="/chunk-aa11.css"><script type="module" crossorigin src="/chunk-${js}.js"></script><a href="/chunky.js">`;
  const open = filesIn(html("bb22"));
  expect(open).toEqual(["/chunk-aa11.css", "/chunk-bb22.js"]);
  expect(isNewer(open, filesIn(html("bb22")))).toBe(false);
  expect(isNewer(open, filesIn(html("cc33")))).toBe(true);
  expect(isNewer(open, filesIn("<h1>Sign in</h1>"))).toBe(false);
  expect(isNewer([], open)).toBe(false);
});

test("one notice: the client's own before the page's, and a question in its place", () => {
  const client = { version: "1.2.0", asked: 0 };
  expect(pillSays(null, false, null)).toBeNull();
  expect(pillSays(null, true, null)).toBe("shell.update.refresh");
  expect(pillSays(client, true, null)).toBe("shell.update.restart");
  expect(pillSays(client, false, "busy")).toBe("shell.update.restartBusy");
  expect(pillSays(null, true, "lose")).toBe("shell.update.refreshLose");
});

test("the pill keeps its words in a narrow rail, for a tooltip and a screen reader", () => {
  const draw = (narrow: boolean, newer: boolean, lang: "en" | "zh") => renderToStaticMarkup(<LangContext.Provider value={lang}><Pill narrow={narrow} client={null} newer={newer} /></LangContext.Provider>);
  expect(draw(false, false, "en")).toBe('<div class="sh-update" role="status"></div>');
  expect(draw(true, true, "zh")).toContain('title="刷新更新"');
  expect(draw(false, true, "en")).toContain("Refresh to update");
});

test("what is typed is saved when the page goes, and what only the page knows is asked about", () => {
  let saved = 0;
  let asked = 0;
  const stay = onLeaving(() => void saved++);
  const settle = atRisk(() => ++asked > 0);
  saveAll();
  expect([saved, wouldLose()]).toEqual([1, true]);
  stay();
  settle();
  const before = asked;
  saveAll();
  wouldLose();
  expect([saved, asked]).toEqual([1, before]);
});
