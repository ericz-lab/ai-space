import { expect, test } from "bun:test";
import { parseFilm, timeline } from "../../../../space/pages/kinds/motion/format.ts";
import { momentOf, placeMoment } from "./index.ts";

const film = (durations: Record<string, number>) =>
  timeline(parseFilm(JSON.stringify({ scenes: Object.entries(durations).map(([id, duration]) => ({ id, file: `${id}.html`, duration })) }), () => true));

test("a moment is found again by scene and time, then at the nearest time; a removed scene is gone", () => {
  const anchor = { kind: "item" as const, path: "/b.html", selector: "", part: "b", key: "b@2.40 #x", data: { scene: "b", t: 2.4, selector: "#x", tag: "h1", text: "Hi", box: { x: 1, y: 2, w: 3, h: 4 } } };
  const m = momentOf(anchor)!;
  expect(m).toEqual({ scene: "b", t: 2.4, selector: "#x", tag: "h1", text: "Hi", box: { x: 1, y: 2, w: 3, h: 4 } });
  // Same version: the exact moment.
  const v1 = film({ a: 3, b: 4 });
  expect(placeMoment(v1, m)).toMatchObject({ s: { id: "b", start: 3 }, t: 2.4 });
  // The scene got longer and moved: still 2.4 s into it.
  const v2 = film({ a: 5, b: 8 });
  expect(placeMoment(v2, m)).toMatchObject({ s: { id: "b", start: 5 }, t: 2.4 });
  // The scene got shorter: the nearest time it still has.
  expect(placeMoment(film({ a: 3, b: 1.5 }), m)!.t).toBe(1.5);
  // The scene was removed: detached.
  expect(placeMoment(film({ a: 3, c: 4 }), m)).toBeNull();
  // An anchor without data falls back to its key.
  expect(momentOf({ kind: "item", path: "/", selector: "", key: "b@1.25 0.5,0.5" })).toEqual({ scene: "b", t: 1.25 });
  expect(momentOf({ kind: "item", path: "/", selector: "", key: "nothing" })).toBeNull();
});
