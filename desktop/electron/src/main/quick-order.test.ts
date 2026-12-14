/**
 * Quick Order's send (src/shared/quick-order.ts `sendOrder`) against the fake Space's capture routes
 * (dev/fake-voice.ts), through the calls the feature uses: `SpaceClient.send` for the words and
 * voice's `postForm` for the picture. No Electron.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import { ordersTarget, sendOrder } from "../shared/quick-order.ts";
import { SpaceClient } from "./space-client.ts";
import { postForm } from "./voice-space.ts";

let fake: FakeSpace;
beforeAll(() => {
  fake = startFakeSpace();
});
afterAll(() => fake.stop());
beforeEach(() => {
  fake.setMode("ready");
  Object.assign(fake.voice, { notes: [], captureFail: [], noTargets: false });
});

const f = (u: string, init?: RequestInit) => fetch(u, { ...init, redirect: "manual" });
const deps = () => {
  const c = new SpaceClient(fake.url, f);
  return { postJson: (p: string, b: unknown) => c.send("POST", p, b), postForm: (p: string, fields: Record<string, string>, file: Parameters<typeof postForm>[4]) => postForm(f, fake.url, p, fields, file), refused: "refused" };
};
const JPEG = new Uint8Array(2048).fill(7);

test("the fake Space offers Orders; an order with its picture arrives as one image call, via screenshot", async () => {
  const target = ordersTarget(await new SpaceClient(fake.url, f).get("/api/capture"));
  expect(target?.id).toBe("space/order");
  const id = crypto.randomUUID();
  const r = await sendOrder(deps(), { text: "Make the header match the title", picture: JPEG, id, target: target! });
  expect(r).toMatchObject({ ok: true, route: "image", label: "Order #12", url: "/#order=12" });
  expect(fake.voice.notes).toEqual([{ route: "image", to: "space/order", text: "Make the header match the title", via: "screenshot", id, file: JPEG.length, fileType: "image/jpeg" }]);
});

test("the picture removed: the text route, via type; a picture refused (413): the words, the same id", async () => {
  const target = ordersTarget(await new SpaceClient(fake.url, f).get("/api/capture"))!;
  const id = crypto.randomUUID();
  expect(await sendOrder(deps(), { text: "Words only", picture: null, id, target })).toMatchObject({ ok: true, route: "text" });
  fake.voice.captureFail = [413];
  const id2 = crypto.randomUUID();
  expect(await sendOrder(deps(), { text: "Too big a picture", picture: JPEG, id: id2, target })).toMatchObject({ ok: true, route: "text" });
  expect(fake.voice.notes.map((n) => [n.route, n.via, n.id])).toEqual([
    ["text", "type", id],
    ["text", "type", id2],
  ]);
});

test("a Space without Orders is told apart", async () => {
  fake.voice.noTargets = true;
  expect(ordersTarget(await new SpaceClient(fake.url, f).get("/api/capture"))).toBeUndefined();
});
