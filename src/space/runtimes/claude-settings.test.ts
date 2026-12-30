import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelGateway } from "../gateway/service.ts";
import { parseGatewayYaml } from "../gateway/config.ts";
import { removeTemp } from "../testing.ts";
import { createClaudeCode } from "./claude-code.ts";
import { ClaudeSettingsFiles } from "./claude-settings.ts";
import type { ChatTurn, CompleteInput } from "./types.ts";

/**
 * The gateway token of a Claude Code process is not in its arguments: every way ai-space starts one,
 * with a stand-in that notes its arguments and what its settings file says and allows.
 */

const CLI = `
import { statSync } from "node:fs";
const args = process.argv.slice(2);
const file = args[args.indexOf("--settings") + 1];
const mode = (statSync(file).mode & 0o777).toString(8);
await Bun.write(process.env.NOTES + "/" + process.pid, JSON.stringify({ args, mode, token: (await Bun.file(file).json()).env.ANTHROPIC_AUTH_TOKEN, env: process.env.ANTHROPIC_AUTH_TOKEN }));
const result = JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s", result: "ok" });
if (args.includes("--permission-prompt-tool")) {
  for await (const line of console) if (line.includes('"type":"user"')) console.log(result);
} else {
  const said = await Bun.stdin.text();
  if (said.includes("crash")) process.exit(3);
  if (said.includes("hang")) await Bun.sleep(60_000);
  await Bun.sleep(100);
  console.log(result);
}
`;

let home = "";
let bin: string[] = [];
let gateway: ModelGateway;
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "space-claude-settings-"));
  await Bun.write(join(home, "claude.ts"), CLI);
  bin = [process.execPath, join(home, "claude.ts")];
  gateway = new ModelGateway({ config: parseGatewayYaml("providers:\n  ds: { messages: 'http://127.0.0.1:9', apiKeyEnv: K, models: [m] }\n", { K: "k" }).config, log: () => {} });
  gateway.listen("http://127.0.0.1:9/api/model-gateway");
});
afterAll(() => removeTemp(home));

/** A runtime with a settings directory of its own, and what its processes noted. */
async function runtime(name: string) {
  const dir = join(home, name, "settings");
  const notes = join(home, name, "notes");
  const rt = createClaudeCode({ name: "gw", kind: "claude-code", bin, chatArgs: [], gateway: "space", models: { basic: "ds/m" } }, { gateway: gateway.link, settings: new ClaudeSettingsFiles(dir) });
  const env = { ...process.env, NOTES: notes };
  return {
    rt, env, dir,
    left: () => readdir(dir),
    notes: async () => Promise.all((await readdir(notes)).map((f) => Bun.file(join(notes, f)).json() as Promise<{ args: string[]; mode: string; token: string; env: string }>)),
  };
}
const turn = (env: ChatTurn["env"], over: Partial<ChatTurn> = {}): ChatTurn => ({ message: "hi", cwd: home, env, ...over }) as ChatTurn;
const until = async (ok: () => Promise<boolean>) => {
  for (let i = 0; i < 200 && !(await ok()); i++) await Bun.sleep(20);
};
type Runtime = Awaited<ReturnType<typeof runtime>>;
const chat = (r: Runtime, over: Partial<ChatTurn>, started?: (h: { kill(): void }) => void) =>
  new Promise<string | null>((resolve) => {
    const h = r.rt.chat!(turn(r.env, over), { onEvent: () => {}, onFinish: resolve });
    started?.(h);
  });

/** Every process had the token from its file, none in its arguments; nothing of them is left. */
async function checked(r: Runtime, processes: number) {
  const notes = await r.notes();
  expect(notes).toHaveLength(processes);
  for (const n of notes) {
    expect(n.token).toStartWith("sgw-");
    expect(n.token).toBe(n.env);
    expect(n.args.join(" ")).not.toContain("sgw-");
    if (process.platform !== "win32") expect(n.mode).toBe("600");
  }
  expect(new Set(notes.map((n) => n.token)).size).toBe(processes);
  await until(async () => (await r.left()).length === 0);
  expect(await r.left()).toEqual([]);
}

test("answers, agent tasks and one-shot turns at the same time: a file each, gone when each ended", async () => {
  const r = await runtime("runs");
  const before = process.env.NOTES;
  process.env.NOTES = r.env.NOTES; // `complete` takes the Server's environment
  try {
    const input: CompleteInput = { prompt: "hello", system: "", model: "haiku", tag: "t", tools: [], timeoutMs: 20_000, maxTokens: 9 };
    const [a, b, c, d] = await Promise.all([r.rt.complete!(input), r.rt.complete!({ ...input, prompt: "crash" }), r.rt.runAgent!({ prompt: "go", cwd: home, env: r.env, signal: new AbortController().signal }), chat(r, {})]);
    expect([a.ok, b.ok, c.ok, d]).toEqual([true, false, true, null]);
  } finally {
    if (before === undefined) delete process.env.NOTES;
    else process.env.NOTES = before;
  }
  await checked(r, 4);
});

test("a stopped turn, a turn whose process does not start, and a resident process", async () => {
  const r = await runtime("chats");
  await chat(r, { message: "hang" }, (h) => void until(async () => (await r.notes().catch(() => [])).length === 1).then(() => h.kill()));
  await checked(r, 1);
  await chat(r, { cwd: join(home, "missing") });
  expect(await r.left()).toEqual([]);
  // The resident process keeps its file between turns: Claude Code may read it again.
  expect(await chat(r, { interactive: true })).toBeNull();
  expect(await r.left()).toHaveLength(1);
  await r.rt.closeLive!();
  await checked(r, 2);
});

test("what a killed Server left goes at boot", async () => {
  const files = new ClaudeSettingsFiles(join(home, "boot"));
  files.write("{}");
  files.sweep();
  expect(await Bun.file(files.write("{}").path).text()).toBe("{}");
  expect(await readdir(join(home, "boot"))).toHaveLength(1);
});
