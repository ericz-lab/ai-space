import { expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Lang, LangContext } from "../i18n.ts";
import { PlanView } from "./DevelopRewind.tsx";
import type { RewindPreview } from "./develop-rewind-api.ts";

const file = (path: string, action: "change" | "remove" | "restore") => ({ path, action, additions: 1, deletions: 0, binary: false });
const preview = { plan: { counts: { change: 2, remove: 1, restore: 1 }, files: [file("a.ts", "change"), file("b.ts", "change"), file("new.ts", "remove"), file("gone.ts", "restore")] } } as unknown as RewindPreview;

test("the rewind's counts are words, in both languages", () => {
  const counts = (lang: Lang) => [...renderToStaticMarkup(h(LangContext.Provider, { value: lang }, h(PlanView, { preview }))).matchAll(/develop-rw-count \w+">([^<]*)</g)].map((m) => m[1]);
  expect(counts("en")).toEqual(["2 to change", "1 to remove", "1 to restore"]);
  expect(counts("zh")).toEqual(["改回 2 个", "删除 1 个", "恢复 1 个"]);
});
