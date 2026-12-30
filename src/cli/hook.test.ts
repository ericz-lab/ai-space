import { describe, expect, test } from "bun:test";
import type { HookView } from "../space/hooks/types.ts";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

const hook: HookView = {
  name: "repo", path: "/hooks/abc", event: "hooks/repo", form: "github", createdAt: new Date().toISOString(), last: { at: new Date().toISOString(), outcome: "signature" },
  tasks: [{ id: "1", app: "bot", name: "triage", enabled: true, filtered: false, acts: true }],
};

describe("space hook", () => {
  test("add names the form and the event, and prints the address and the secret", async () => {
    const r = await runCli(["hook", "add", "repo", "--github", "--event", "bot/github"], (t) => t.scripted.reply({ status: 201, body: { ok: true, hook, secret: "s3cr3t" } }));
    expect(r.code).toBe(EXIT.ok);
    expect(r.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8700/api/hooks", body: { name: "repo", form: "github", event: "bot/github" } });
    expect(r.out).toContain("address  http://127.0.0.1:8700/hooks/abc");
    expect(r.out).toContain("s3cr3t");
    expect((await runCli(["hook", "add"])).code).toBe(EXIT.usage);
  });

  test("ls and show say why the last one was refused, and warn of an agent that acts", async () => {
    const ls = await runCli(["hook", "ls"], (t) => t.scripted.reply({ status: 200, body: { ok: true, hooks: [hook] } }));
    expect(ls.out.join("\n")).toContain("refused: signature");
    const show = await runCli(["hook", "show", "repo"], (t) => {
      t.scripted.reply({ status: 200, body: { ok: true, hook } });
      t.scripted.reply({ status: 200, body: { ok: true, deliveries: [{ id: 1, at: hook.createdAt, outcome: "accepted", bytes: 12, event: 9, tasks: 1, delivery: "d-1" }] } });
    });
    expect(show.out.join("\n")).toMatch(/starts bot\/triage {2}! an agent that acts without asking/);
    expect(show.out.join("\n")).toContain("#9");
  });

  test("rotate and rm ask without --yes", async () => {
    expect((await runCli(["hook", "rm", "repo"])).code).toBe(EXIT.usage);
    const rm = await runCli(["hook", "rm", "repo", "--yes"], (t) => t.scripted.reply({ status: 200, body: { ok: true } }));
    expect(rm.calls[0]).toMatchObject({ method: "DELETE", url: "http://127.0.0.1:8700/api/hooks/repo" });
    const rotate = await runCli(["hook", "rotate", "repo", "-y"], (t) => t.scripted.reply({ status: 200, body: { ok: true, hook, secret: "new" } }));
    expect(rotate.calls[0]).toMatchObject({ method: "POST", url: "http://127.0.0.1:8700/api/hooks/repo/rotate" });
    expect(rotate.out).toContain("new");
  });
});
