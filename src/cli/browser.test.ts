import { expect, test } from "bun:test";
import { runCli } from "./testing.ts";

const page = { status: 200, body: { ok: true, url: "https://example.com/", title: "Shop", text: '@1 button "Buy"' } };
const run = (...args: string[]) => runCli(["browser", ...args], (t) => t.scripted.reply(page));

test("click takes a snapshot's number or a point on the screenshot", async () => {
  expect((await run("click", "3f2a", "@3")).calls[0]).toMatchObject({ method: "POST", url: expect.stringMatching(/\/api\/browser\/tasks\/3f2a\/act$/), body: { do: "click", ref: "@3" } });
  expect((await run("click", "3f2a", "420,260.5")).calls[0]?.body).toEqual({ do: "click", x: 420, y: 260.5 });
  for (const wrong of ["Save", "420,", "420,260,3", "@420,260"]) {
    const r = await run("click", "3f2a", wrong);
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
  }
});

test("hold says how long, and with what", async () => {
  expect((await run("hold", "3f2a", "@3")).calls[0]?.body).toEqual({ do: "hold", ref: "@3" });
  expect((await run("hold", "3f2a", "420,260", "--for", "1.5s", "--touch")).calls[0]?.body).toEqual({ do: "hold", x: 420, y: 260, ms: 1500, touch: true });
  expect((await run("hold", "3f2a", "@3", "--for", "long")).code).toBe(2);
  expect((await run("hold", "3f2a")).code).toBe(2);
});
