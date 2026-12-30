import { afterEach, expect, test } from "bun:test";
import { eventually } from "../testing.ts";
import { Feishu, feishuConfig, incomingOf, plainMarkdown } from "./feishu.ts";
import { type Frame, decodeFrame, encodeFrame } from "./feishu-frame.ts";
import { fakeFeishu, received } from "./testing-feishu.ts";
import { type Incoming, SendLater } from "./types.ts";

/** Feishu's side of the messengers: its frames, its long connection and its messages, against a stand-in. */

const APP = "cli_a1b2c3d4e5f60718";
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

function connect(over: { appSecret?: string; keep?: (m: Incoming) => void } = {}) {
  const fake = fakeFeishu({ appId: APP, appSecret: "s3cret-s3cret" });
  const heard: Incoming[] = [];
  const log: string[] = [];
  const feishu = new Feishu({ appId: APP, appSecret: over.appSecret ?? "s3cret-s3cret", api: fake.url, accounts: fake.url, waitMs: 5, socket: { joinMs: 60, refusedMs: 40 }, log: (l) => void log.push(l) });
  const start = async () => {
    feishu.start({ message: (m) => { over.keep?.(m); heard.push(m); }, changed: () => {} });
    expect(await eventually(() => feishu.connection().state === "ready")).toBe(true);
  };
  cleanups.push(() => fake.stop(), () => feishu.stop());
  return { fake, feishu, heard, log, start };
}

test("a frame is read back as it was written, and fields it does not know are skipped", () => {
  const f: Frame = { seq: 300n, log: (1n << 63n) + 5n, service: 7, method: 1, headers: [["type", "event"], ["长", "x".repeat(200)]], encoding: "", type: "json", payload: new Uint8Array([0, 255, 1]), logNew: "n" };
  expect(decodeFrame(encodeFrame(f))).toEqual(f);
  // Written by hand from the .proto: SeqID 1, LogID 2, service 3, method 0, header { type: ping }.
  const ping = [0x08, 1, 0x10, 2, 0x18, 3, 0x20, 0, 0x2a, 12, 0x0a, 4, ...Buffer.from("type"), 0x12, 4, ...Buffer.from("ping")];
  expect([...encodeFrame({ seq: 1n, log: 2n, service: 3, method: 0, headers: [["type", "ping"]] })]).toEqual(ping);
  expect(decodeFrame(new Uint8Array([...ping, 0x7a, 2, 1, 2, 0x85, 1, 1, 2, 3, 4])).headers).toEqual([["type", "ping"]]);
  for (const bad of [[0x08], [0x42, 5, 1], [0x0b], [0x08, ...Array.from({ length: 11 }, () => 0xff)]]) expect(() => decodeFrame(new Uint8Array(bad))).toThrow("not a frame");
});

test("a message arrives and is acknowledged with its own frame", async () => {
  const s = connect();
  await s.start();
  expect(await eventually(() => s.fake.state.pings > 0)).toBe(true);
  const id = s.fake.push(received({ id: "om_1", user: "ou_ann", app: APP, text: "hello" }));
  expect(await eventually(() => s.fake.acks.length === 1)).toBe(true);
  expect(s.heard).toEqual([{ id: "om_1", user: "ou_ann", tenant: "ten", direct: true, person: true, text: "hello" }]);
  expect(s.fake.acks[0]).toMatchObject({ id, code: 200 });
  expect(s.fake.acks[0]!.headers.map(([k]) => k)).toEqual(["type", "message_id", "sum", "seq", "trace_id", "biz_rt"]);
});

test("one that could not be kept is asked for again; one that makes no sense is not", async () => {
  const s = connect({ keep: () => { throw new Error("disk full"); } });
  await s.start();
  s.fake.push(received({ id: "om_1", user: "ou_ann", app: APP, text: "hello" }));
  s.fake.push("not json");
  s.fake.push({ header: { event_type: "im.message.receive_v1" } });
  expect(await eventually(() => s.fake.acks.length === 3)).toBe(true);
  expect(s.fake.acks.map((a) => a.code)).toEqual([500, 200, 200]);
});

test("a message in parts is joined in order, and one with a part missing is dropped", async () => {
  const s = connect();
  await s.start();
  s.fake.push(received({ id: "om_1", user: "ou_ann", app: APP, text: "长".repeat(500) }), { parts: 3, order: [2, 0, 1] });
  expect(await eventually(() => s.heard.length === 1)).toBe(true);
  expect(s.heard[0]!.text).toBe("长".repeat(500));
  s.fake.push(received({ id: "om_2", user: "ou_ann", app: APP, text: "half" }), { parts: 2, order: [0], id: "half" });
  await Bun.sleep(120);
  s.fake.push(received({ id: "om_2", user: "ou_ann", app: APP, text: "half" }), { parts: 2, order: [1], id: "half" });
  s.fake.push(received({ id: "om_3", user: "ou_ann", app: APP, text: "whole" }));
  expect(await eventually(() => s.heard.length === 2)).toBe(true);
  expect(s.heard[1]!.id).toBe("om_3");
  // The answer to Feishu goes out after the message was handed on.
  expect(await eventually(() => s.fake.acks.length === 2)).toBe(true);
});

test("a broken connection comes back by itself, and none after a stop", async () => {
  const s = connect();
  await s.start();
  s.fake.drop();
  expect(await eventually(() => s.fake.state.asked === 2 && s.feishu.connection().state === "ready")).toBe(true);
  // Feishu is busy for a while.
  s.fake.state.endpoint = 1;
  s.fake.drop();
  expect(await eventually(() => s.feishu.connection().problem === "no (1)")).toBe(true);
  expect(s.feishu.connection().state).toBe("offline");
  s.fake.state.endpoint = 0;
  expect(await eventually(() => s.feishu.connection().state === "ready")).toBe(true);
  s.feishu.stop();
  const asked = s.fake.state.asked;
  await Bun.sleep(150);
  expect([s.fake.state.asked, s.fake.sockets.size]).toEqual([asked, 0]);
});

test("a wrong secret is said to be refused, without the secret", async () => {
  const s = connect({ appSecret: "wrong-wrong" });
  s.feishu.start({ message: () => {}, changed: () => {} });
  expect(await eventually(() => s.feishu.connection().state === "refused")).toBe(true);
  expect(s.feishu.connection().problem).toBe("app secret is wrong (514)");
  await expect(s.feishu.send("ou_ann", "hi", "k")).rejects.toThrow("no access token: wrong");
  expect(JSON.stringify([s.feishu.connection(), s.log])).not.toContain("wrong-wrong");
});

test("an answer goes out once: after a rate limit, a stale token, and a lost reply", async () => {
  const s = connect();
  s.fake.state.answers = [{ status: 429, body: { code: 99991400 }, headers: { "x-ogw-ratelimit-reset": "2" } }, { status: 400, body: { code: 230020, msg: "too fast" } }, { status: 400, body: { code: 99991663, msg: "expired" } }, { status: 502, body: {} }];
  await s.feishu.send("ou_ann", "**hi**", "m1#0");
  await s.feishu.send("ou_ann", "**hi**", "m1#0");
  await s.feishu.send("ou_ann", "two", "m1#1");
  expect(s.fake.sent.map((m) => [m.type, m.text, m.token])).toEqual([["post", "**hi**", "Bearer t-2"], ["post", "two", "Bearer t-2"]]);
  expect(s.fake.sent[0]!.uuid.length).toBeLessThanOrEqual(50);
});

test("a token that cannot be had for a moment is asked for again, one that is refused is not", async () => {
  const s = connect();
  s.fake.state.tokenAnswers = [{ status: 503, body: {} }, { status: 429, body: {} }];
  await s.feishu.send("ou_ann", "hi", "m1");
  expect(s.fake.sent.map((m) => m.text)).toEqual(["hi"]);
  const wrong = connect({ appSecret: "wrong-wrong" });
  await expect(wrong.feishu.send("ou_ann", "hi", "m1")).rejects.toBeInstanceOf(SendLater);
  expect(wrong.fake.state.tokensAsked).toBe(1);
});

test("a send that failed for now says so, and whether it may have arrived", async () => {
  const s = connect();
  const failed = async () => (await s.feishu.send("ou_ann", "hi", "m1").catch((e: unknown) => e)) as SendLater;
  s.fake.state.tokenAnswers = Array.from({ length: 5 }, () => ({ status: 503, body: {} }));
  expect(await failed()).toMatchObject({ unsure: false });
  s.fake.state.answers = Array.from({ length: 5 }, () => ({ status: 429, body: { code: 99991400 } }));
  expect(await failed()).toMatchObject({ unsure: false });
  s.fake.state.answers = Array.from({ length: 5 }, () => ({ status: 502, body: {} }));
  expect(await failed()).toMatchObject({ unsure: true });
  await s.fake.stop();
  const gone = await failed();
  expect(gone).toBeInstanceOf(SendLater);
  expect(gone.unsure).toBe(false);
});

test("what Feishu cannot show formatted is sent plain, and what it refuses for good is an error", async () => {
  const s = connect();
  s.fake.state.answers = [{ status: 400, body: { code: 230001, msg: "invalid content" } }];
  await s.feishu.send("ou_ann", "a | b", "m1");
  expect(s.fake.sent).toMatchObject([{ type: "text", text: "a | b" }]);
  s.fake.state.answers = [{ status: 403, body: { code: 230013, msg: "Bot has NO availability to this user" } }];
  await expect(s.feishu.send("ou_ann", "x", "m2")).rejects.toThrow("230013");
});

test("nothing in an answer rings for everyone or names a picture", () => {
  expect(plainMarkdown('<at user_id="all"></at> < AT id=all> <b> ![x](img_1)')).toBe('＜at user_id="all">＜/at> ＜ AT id=all> <b> [x](img_1)');
});

test("rich text is read as text; pictures, other apps and other events are not", () => {
  const post = JSON.stringify({ title: "Plan", content: [[{ tag: "text", text: "see " }, { tag: "a", text: "this", href: "https://e.x/" }], [{ tag: "at", user_name: "Bo" }, { tag: "img", image_key: "k" }]] });
  expect(incomingOf(received({ id: "1", user: "u", app: APP, type: "post", content: post }), APP)?.text).toBe("Plan\nsee this (https://e.x/)\n@Bo[picture]");
  expect(incomingOf(received({ id: "1", user: "u", app: APP, text: "hi @_user_1", mentions: [{ key: "@_user_1", name: "Bo" }] }), APP)?.text).toBe("hi @Bo");
  expect(incomingOf(received({ id: "1", user: "u", app: APP, type: "image", content: '{"image_key":"k"}' }), APP)?.text).toBeNull();
  expect(incomingOf(received({ id: "1", user: "u", app: APP, content: "{" }), APP)?.text).toBeNull();
  expect(incomingOf(received({ id: "1", user: "u", app: "cli_other0000", text: "hi" }), APP)).toBeUndefined();
  expect(incomingOf({ header: { event_type: "im.chat.updated_v1", app_id: APP }, event: {} }, APP)).toBeUndefined();
  for (const junk of [null, 1, "x", [], {}, { header: 1 }]) expect(incomingOf(junk, APP)).toBeUndefined();
});

test("the environment names the app, and may name other addresses", () => {
  expect(feishuConfig({ SPACE_FEISHU_APP_ID: APP })).toBeUndefined();
  expect(feishuConfig({ SPACE_FEISHU_APP_ID: APP, SPACE_FEISHU_APP_SECRET: "s", SPACE_FEISHU_API: "https://open.larksuite.com/" })).toEqual({ appId: APP, appSecret: "s", api: "https://open.larksuite.com", accounts: "https://accounts.feishu.cn" });
});
