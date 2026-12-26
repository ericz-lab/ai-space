import { expect, test } from "bun:test";
import { areaFor, clientSection, readGiven } from "./client-settings.ts";

const items = [{ id: "voice", title: "Voice", icon: "data:image/svg+xml,x" }];

test("the client's sections are read as it writes them, and nothing else counts as them", () => {
  expect(readGiven(JSON.stringify({ title: "Desktop Client", items, shown: null }))).toEqual({ group: { id: "client", title: "Desktop Client", items }, shown: null });
  expect(readGiven(JSON.stringify({ title: "Desktop Client", items, shown: "voice" }))?.shown).toBe("voice");
  for (const raw of [null, "", "{", "[]", "null", JSON.stringify({ title: "Desktop Client" }), JSON.stringify({ title: "Desktop Client", items: [] })]) expect(readGiven(raw)).toBeNull();
});

test("a key names one of the client's sections or not", () => {
  expect(clientSection("client:voice")).toBe("voice");
  for (const key of ["general", "other:voice", "", null, undefined]) expect(clientSection(key)).toBeNull();
});

test("the client's view gets the content area, less a notice at its foot, and none of it under something", () => {
  const page = { width: 1280, height: 800 };
  const area = { left: 512, top: 44, right: 1280, bottom: 800 };
  expect(areaFor(area, page, [], [])).toEqual({ left: 512, top: 44, right: 0, bottom: 0 });
  // A menu of the rail beside it, then one over it.
  expect(areaFor(area, page, [{ left: 0, top: 40, right: 300, bottom: 200 }], [])).not.toBeNull();
  expect(areaFor(area, page, [{ left: 200, top: 40, right: 513, bottom: 200 }], [])).toBeNull();
  expect(areaFor(area, page, [], [{ left: 600, top: 740, right: 900, bottom: 784 }])).toEqual({ left: 512, top: 44, right: 0, bottom: 68 });
  expect(areaFor({ ...area, right: 512 }, page, [], [])).toBeNull();
});
