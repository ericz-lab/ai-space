/**
 * Quick Order's send (src/shared/quick-order.ts `sendOrder`) against the fake Space's capture routes
 * (dev/fake-voice.ts), through the calls the feature uses: `SpaceClient.send` for the words and
 * voice's `postForm` for the picture. No Electron.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import { captureTargets } from "../../dev/fake-voice.ts";
import { answerPage, orderId, orderTargets, sendOrder } from "../shared/quick-order.ts";
import { SpaceClient } from "./space-client.ts";
import { postForm } from "./voice-space.ts";

let fake: FakeSpace;
beforeAll(() => {
  fake = startFakeSpace();
});
afterAll(() => fake.stop());
beforeEach(() => {
  fake.setMode("ready");
  Object.assign(fake.voice, { notes: [], captureFail: [], targets: captureTargets(1), noTargets: false });
});

const f = (u: string, init?: RequestInit) => fetch(u, { ...init, redirect: "manual" });
const deps = () => {
  const c = new SpaceClient(fake.url, f);
  return { postJson: (p: string, b: unknown) => c.send("POST", p, b), postForm: (p: string, fields: Record<string, string>, file: Parameters<typeof postForm>[4]) => postForm(f, fake.url, p, fields, file), refused: "refused" };
};
const targets = async () => orderTargets(await new SpaceClient(fake.url, f).get("/api/capture"));
const JPEG = new Uint8Array(2048).fill(7);

test("the fake Space offers Orders; an order with its picture arrives as one image call, via screenshot", async () => {
  const [target, ...others] = await targets();
  expect(others).toEqual([]);
  expect(target?.id).toBe("space/order");
  const id = crypto.randomUUID();
  const r = await sendOrder(deps(), { text: "Make the header match the title", picture: JPEG, id, target: target! });
  expect(r).toMatchObject({ ok: true, route: "image", label: "Order #12", url: "/#order=12" });
  expect(fake.voice.notes).toEqual([{ route: "image", to: "space/order", text: "Make the header match the title", via: "screenshot", id, file: JPEG.length, fileType: "image/jpeg" }]);
});

test("the picture removed: the text route, via type; a picture refused (413): the words, the same id", async () => {
  const target = (await targets())[0]!;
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

test("another app's target: a failed try there, then Orders under an id of its own; the app's answer opens the app", async () => {
  fake.voice.targets = captureTargets(2);
  const [orders, app] = await targets();
  expect([orders?.id, app?.id]).toEqual(["space/order", "digest/look-into"]);
  const ids = new Map<string, string>();
  const send = (target: typeof app) => sendOrder(deps(), { text: "Is this a topic for us?", picture: JPEG, id: orderId(ids, target!.id), target: target! });
  fake.voice.captureFail = [500];
  expect(await send(app)).toEqual({ ok: false, reason: "database is locked" });
  expect(await send(orders)).toMatchObject({ ok: true, label: "Order #12" });
  const kept = await send(app);
  expect(kept).toMatchObject({ ok: true, route: "image", label: "Note #13", url: "/?look=13" });
  expect(fake.voice.notes.map((n) => [n.to, n.id])).toEqual([["space/order", ids.get("space/order")!], ["digest/look-into", ids.get("digest/look-into")!]]);
  expect(answerPage(kept.ok ? kept.url : undefined, app!, { space: fake.url, apps: [{ ref: "digest", link: "/_space/apps/digest" }], lang: "en" })).toBe(`${fake.url}/_space/apps/digest?path=%2F%3Flook%3D13`);
});

test("a Space with nowhere to send is told apart; one without Orders sends to the app it has", async () => {
  fake.voice.noTargets = true;
  expect(await targets()).toEqual([]);
  fake.voice.noTargets = false;
  fake.voice.targets = captureTargets(2).filter((t) => t.id !== "space/order");
  expect((await targets()).map((t) => t.id)).toEqual(["digest/look-into"]);
});
