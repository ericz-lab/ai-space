import { expect, test } from "bun:test";
import { codeLines } from "./remote.ts";
import { runCli } from "./testing.ts";
import { EXIT, type Io } from "./types.ts";

const URL_ = "https://abc.relay.test:8443/pair#code";
const view = (over: Record<string, unknown> = {}) => ({ ok: true, enabled: true, terminal: false, state: "ready", relay: "relay.test:8443", url: "https://abc.relay.test:8443", label: "abc", devices: [], here: true, ...over });
const claimed = { ok: true, id: "p1", state: "claimed", expiresAt: "", device: "iPhone · Safari", number: "0427" };

const json = (body: object) => ("status" in body && "body" in body ? body : { status: 200, body }) as { status: number; body: unknown };

/** A person at a terminal who gives `answers`, and a Space that answers in this order. */
async function atTerminal(argv: string[], replies: object[], answers: string[], over: Partial<Io> = {}) {
  const asked: string[] = [];
  const r = await runCli(["remote", ...argv], (t) => { for (const x of replies) t.scripted.reply(json(x)); }, {
    isTTY: true, stdoutTTY: true, columns: 120, pollMs: 1, prompt: async (q) => { asked.push(q); return answers.shift() ?? ""; }, ...over,
  });
  return { ...r, asked, text: r.out.join("\n"), sent: r.calls.map((c) => `${c.method} ${new URL(c.url).pathname}${c.body ? ` ${typeof c.body === "string" ? c.body : JSON.stringify(c.body)}` : ""}`) };
}
const off = view({ enabled: false, state: "off", url: undefined });

test("a first device: turned on with a yes, waited for, shown as code and link, and let in by its number", async () => {
  const r = await atTerminal(["pair"], [off, view(), view({ state: "connecting" }), view({ state: "certificate" }), view(), { ok: true, id: "p1", url: URL_ }, { ...claimed, state: "waiting" }, claimed, { ok: true }], ["y", "", "y"]);
  expect(r.code).toBe(0);
  expect(r.sent).toEqual(["GET /api/remote", 'PUT /api/remote {"enabled":true}', "GET /api/remote", "GET /api/remote", "GET /api/remote", "POST /api/remote/pairings {}", "GET /api/remote/pairings/p1", "GET /api/remote/pairings/p1", 'POST /api/remote/pairings/p1 {"allow":true}']);
  for (const words of ["Let's Encrypt under its Subscriber Agreement", URL_, "iPhone · Safari", "0427", "Connected."]) expect(r.text).toContain(words);
  expect(r.err).toEqual(["connecting to the relay…", "getting a certificate, about a minute the first time…"]);
  // An Enter pressed while it was waiting is no answer.
  expect(r.asked).toHaveLength(3);
});

test("a no turns nothing on, and a no at the number refuses the device", async () => {
  expect((await atTerminal(["pair"], [off], ["n"])).sent).toEqual(["GET /api/remote"]);
  const r = await atTerminal(["pair"], [view(), view(), { ok: true, id: "p1", url: URL_ }, claimed, { ok: true }], ["n"]);
  expect([r.code, r.sent.at(-1)]).toEqual([1, 'POST /api/remote/pairings/p1 {"allow":false}']);
});

test("nobody but the owner at a terminal of this machine turns it on or lets a device in", async () => {
  const token = { SPACE_HOME: "/nonexistent/space-cli-test", SPACE_API_TOKEN: "op-token" };
  for (const verb of ["pair", "on"]) {
    for (const env of [{ SPACE_RUN_TOKEN: "srt_x" }, { SPACE_AGENT_ID: "a/b" }, { SPACE_APP: "notes" }]) {
      const r = await atTerminal([verb], [], ["y", "y"], { env: { ...token, ...env } });
      expect([r.code, r.sent, r.err[0]?.includes("only the Space's owner")]).toEqual([EXIT.failed, [], true]);
    }
    for (const over of [{ isTTY: false }, { stdoutTTY: false }]) expect((await atTerminal([verb], [], ["y"], over)).code).toBe(EXIT.usage);
    const far = await atTerminal([verb, "--url", "https://space.example.com"], [], ["y"]);
    expect([far.code, far.sent]).toEqual([EXIT.usage, []]);
    // No flag answers for them.
    expect((await atTerminal([verb, "--yes"], [], [])).code).toBe(EXIT.usage);
  }
});

test("what keeps a device out is told with what to do, also a reason that is not known", async () => {
  const told = async (over: Record<string, unknown>) => { const r = await atTerminal(["on"], [view(), view({ url: undefined, ...over })], []); expect(r.code).toBe(1); return r.err.join("\n"); };
  expect(await told({ state: "refused", refusal: "not-allowed" })).toContain("whoever runs the relay: abc");
  expect(await told({ state: "refused", refusal: "sleeping" })).toContain("(sleeping)");
  expect(await told({ state: "connecting", apart: "blocked" })).toContain("relay.test:8443 doesn't answer");
  expect(await told({ state: "certificate", problem: "the certificate authority refused (429): too many" })).toContain("no more certificates");
  expect((await atTerminal(["pair"], [view({ state: "unsupported" })], [])).err.join()).toContain("Windows");
});

test("a code that ran out says so, before a device came and after", async () => {
  const made = { ok: true, id: "p1", url: URL_ };
  expect((await atTerminal(["pair"], [view(), view(), made, { ...claimed, state: "expired" }], [])).err.join()).toContain("run out");
  const late = await atTerminal(["pair"], [view(), view(), made, claimed, { status: 409, body: { ok: false, error: "no device is waiting on this code" } }], ["y"]);
  expect([late.code, late.err.join().includes("too long")]).toEqual([1, true]);
});

test("the state and the devices are for anybody on the machine to read, and one is removed by its id", async () => {
  const devices = [{ id: 3, name: "iPad", createdAt: "", lastSeenAt: null }];
  const s = await runCli(["remote"], (t) => t.scripted.reply(json(view({ devices }))));
  for (const words of ["ready", "https://abc.relay.test:8443", "3   iPad    never"]) expect(s.out.join("\n")).toContain(words);
  const gone = await runCli(["remote", "remove", "3", "--yes"], (t) => { t.scripted.reply(json(view({ devices }))); t.scripted.reply(json({ ok: true })); });
  expect([gone.code, gone.calls[1]!.url.endsWith("/api/remote/devices/3")]).toEqual([0, true]);
  expect((await runCli(["remote", "remove", "9", "--yes"], (t) => t.scripted.reply(json(view({ devices }))))).code).toBe(1);
});

test("the code is black on white and left out where it does not fit", () => {
  const rows = codeLines(URL_, 120);
  expect(rows.length).toBeGreaterThan(14);
  expect(rows.every((r) => r.startsWith("\x1b[38;5;231;48;5;16m") && r.endsWith("\x1b[0m"))).toBe(true);
  expect(codeLines(URL_, 20)).toEqual([]);
});
