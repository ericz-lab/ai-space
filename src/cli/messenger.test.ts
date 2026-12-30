import { describe, expect, test } from "bun:test";
import type { MessengersView } from "../space/messengers/types.ts";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

const at = new Date().toISOString();
const view: MessengersView = {
  here: true, agents: [],
  messengers: [{ platform: "feishu", connection: { state: "refused", problem: "app secret is wrong (514)" }, appId: "cli_a1b2c3d4e5f60718", fixed: false, people: [{ name: "Ann", agent: "space/assistant", approve: false, createdAt: at }], waiting: [{ name: "Bo", expiresAt: at }], ignored: [{ reason: "stranger", count: 3, lastAt: at }] }],
};

describe("space messenger", () => {
  test("ls says how the connection is, who may write and what was ignored", async () => {
    const r = await runCli(["messenger", "ls"], (t) => t.scripted.reply({ status: 200, body: { ok: true, ...view } }));
    const out = r.out.join("\n");
    for (const words of ["refused: app secret is wrong (514)", "Ann", "a code for Bo waits", "ignored 3 from people not bound"]) expect(out).toContain(words);
  });

  test("connect takes the secret from a pipe or a hidden question, never as an argument", async () => {
    const r = await runCli(["messenger", "connect", "feishu", "--app-id", "cli_x", "--secret-stdin"], (t) => { t.io.stdin = async () => "s3cret\n"; t.scripted.reply({ status: 200, body: { ok: true, ...view } }); });
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8700/api/messengers/feishu", body: { appId: "cli_x", appSecret: "s3cret" } });
    expect(r.out.join("\n")).not.toContain("s3cret");
    expect((await runCli(["messenger", "connect", "feishu"])).code).toBe(EXIT.usage);
    expect((await runCli(["messenger", "connect", "telegram"])).code).toBe(EXIT.usage);
  });

  test("bind prints the code; set and unbind name the person", async () => {
    const bind = await runCli(["messenger", "bind", "Ann", "--approve", "on"], (t) => t.scripted.reply({ status: 201, body: { ok: true, code: "ABCD2345", expiresAt: at } }));
    expect(bind.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8700/api/messengers/feishu/people", body: { name: "Ann", approve: true } });
    expect(bind.out).toContain("ABCD2345");
    const set = await runCli(["messenger", "set", "Ann B", "--agent", "todo/bot"], (t) => t.scripted.reply({ status: 200, body: { ok: true } }));
    expect(set.calls[0]).toMatchObject({ method: "PATCH", url: "http://127.0.0.1:8700/api/messengers/feishu/people/Ann%20B", body: { agent: "todo/bot" } });
    expect((await runCli(["messenger", "set", "Ann"])).code).toBe(EXIT.usage);
    expect((await runCli(["messenger", "set", "Ann", "--approve", "yes"])).code).toBe(EXIT.usage);
    expect((await runCli(["messenger", "unbind", "Ann"])).code).toBe(EXIT.usage);
    const rm = await runCli(["messenger", "unbind", "Ann", "-y"], (t) => t.scripted.reply({ status: 200, body: { ok: true } }));
    expect(rm.calls[0]).toMatchObject({ method: "DELETE" });
  });
});
