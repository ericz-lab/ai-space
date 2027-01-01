import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createDictationLengthRoutes, DictationLength } from "./length.ts";

test("90 seconds until set; what is set is kept, within its bounds", async () => {
  const db = new Database(":memory:"), routes = createDictationLengthRoutes(new DictationLength(db))["/api/voice/length"]!;
  const ask = async (seconds?: unknown) => {
    const req = Object.assign(new Request("http://x/api/voice/length", seconds === undefined ? {} : { method: "PUT", body: JSON.stringify({ seconds }) }), { params: {} });
    const r = await (seconds === undefined ? routes.GET : routes.PUT)(req);
    return { status: r.status, ...((await r.json()) as { seconds?: number }) };
  };
  expect(await ask()).toMatchObject({ status: 200, seconds: 90 });
  expect(await ask(2400)).toMatchObject({ status: 200, seconds: 2400 });
  for (const bad of [0, 29, 2701, 90.5, "600", null]) expect((await ask(bad)).status).toBe(400);
  expect(new DictationLength(db).seconds).toBe(2400);
});
