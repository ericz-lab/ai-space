import type { Engine } from "../space/harness/engine.ts";
import type { Line } from "../space/harness/protocol.ts";
import { type FlagSpec, parseArgs } from "./args.ts";
import { EXIT, type Noun, UsageError } from "./types.ts";

/**
 * `space harness` (docs/harness.md#protocol): ai-space's own agent as one process per conversation, with Claude
 * Code's flags and its `stream-json` over stdio. The Server starts it (src/space/runtimes/space-harness.ts); by hand
 * it answers one message. `main.ts` hands it its words unread, since `--json` or `-h` inside a prompt are not the
 * CLI's, and it is imported only then.
 */

const SPEC = {
  print: { kind: "bool", alias: "p" },
  "input-format": { kind: "value" },
  "output-format": { kind: "value" },
  verbose: { kind: "bool" },
  "include-partial-messages": { kind: "bool" },
  "replay-user-messages": { kind: "bool" },
  "permission-prompt-tool": { kind: "value" },
  "permission-mode": { kind: "value" },
  "dangerously-skip-permissions": { kind: "bool" },
  model: { kind: "value" },
  effort: { kind: "value" },
  resume: { kind: "value", alias: "r" },
  continue: { kind: "bool", alias: "c" },
  "session-id": { kind: "value" },
  "fork-session": { kind: "bool" },
  "resume-session-at": { kind: "value" },
  "no-session-persistence": { kind: "bool" },
  "append-system-prompt": { kind: "value" },
  "system-prompt": { kind: "value" },
  "add-dir": { kind: "list" },
  allowedTools: { kind: "list" },
  "allowed-tools": { kind: "list" },
  disallowedTools: { kind: "list" },
  "disallowed-tools": { kind: "list" },
  tools: { kind: "list" },
  "max-turns": { kind: "value" },
  "mcp-config": { kind: "list" },
  "strict-mcp-config": { kind: "bool" },
  settings: { kind: "value" },
  version: { kind: "bool", alias: "v" },
  help: { kind: "bool", alias: "h" },
} satisfies FlagSpec;

const USAGE = [
  "usage: space harness -p [PROMPT] [flags]",
  "",
  "  ai-space's own agent, one process per conversation, with Claude Code's flags and protocol.",
  "  PROMPT comes from stdin when it is not given. The model: ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN.",
  "",
  "  --output-format text|json|stream-json   --input-format text|stream-json",
  "  --include-partial-messages  --replay-user-messages  --permission-prompt-tool stdio",
  "  --model NAME  --effort low|medium|high|xhigh|max  --max-turns N",
  "  --permission-mode default|acceptEdits|plan|bypassPermissions",
  "  --resume ID | --continue  [--fork-session] [--resume-session-at MESSAGE]  --session-id ID  --no-session-persistence",
  "  --tools A,B  --allowedTools RULES  --disallowedTools RULES  --add-dir DIR  --settings FILE",
  "  --mcp-config FILE  --strict-mcp-config  --system-prompt TEXT  --append-system-prompt TEXT",
  "",
  "docs/harness.md is the design. For a conversation in this terminal, use `space`.",
];

/** Names and rules by commas or spaces, but not those inside a rule's brackets: `Bash(git log:*),Read`. */
export function ruleList(values: string[] | undefined): string[] | undefined {
  return values?.flatMap((v) => v.match(/(?:[^\s,()]|\((?:[^()]|\([^()]*\))*\))+/g) ?? []);
}

/** What a background command may still take once nobody writes any more; an agent is waited for. */
const COMMAND_GRACE_MS = 5_000;

/** How often a harness whose input has ended looks whether its driver is still there. */
const PARENT_LOOK_MS = 250;

export async function runHarness(argv: string[]): Promise<number> {
  const parent = process.ppid;
  const fail = (text: string, code: number = EXIT.usage) => {
    console.error(`space harness: ${text}`);
    return code;
  };
  let parsed;
  try {
    parsed = parseArgs(argv, SPEC);
  } catch (e) {
    return fail((e as Error).message);
  }
  const { flags: f, positional } = parsed;
  if (f.help) {
    console.log(USAGE.join("\n"));
    return EXIT.ok;
  }
  const { readVersion } = await import("../space/version.ts");
  if (f.version) {
    console.log(`${await readVersion()} (Space harness)`);
    return EXIT.ok;
  }

  const input = f["input-format"] ?? "text", output = f["output-format"] ?? "text";
  if (!f.print) return fail("give it a message with -p, or use `space` for a conversation in this terminal");
  if (!["text", "stream-json"].includes(input)) return fail(`--input-format is text or stream-json, not ${input}`);
  if (!["text", "json", "stream-json"].includes(output)) return fail(`--output-format is text, json or stream-json, not ${output}`);
  if (input === "stream-json" && output !== "stream-json") return fail("--input-format stream-json needs --output-format stream-json");
  const prompter = f["permission-prompt-tool"];
  if (prompter !== undefined && prompter !== "stdio") return fail("--permission-prompt-tool knows only stdio");
  if (prompter && input !== "stream-json") return fail("--permission-prompt-tool stdio needs --input-format stream-json: that is where the answers come from");
  if (f["resume-session-at"] && !f.resume && !f.continue) return fail("--resume-session-at needs --resume");
  if (positional.length > 1) return fail(`one prompt, in quotes; there are ${positional.length} words besides the flags`);
  const maxTurns = f["max-turns"] === undefined ? undefined : Number(f["max-turns"]);
  if (maxTurns !== undefined && !(Number.isInteger(maxTurns) && maxTurns > 0)) return fail(`--max-turns is a whole number above 0, not ${f["max-turns"]}`);

  let prompt = "";
  if (input === "text") {
    prompt = positional[0] && positional[0] !== "-" ? positional[0] : await Bun.stdin.text();
    if (!prompt.trim()) return fail("the prompt is empty: give it behind -p or on stdin");
  }

  const [{ assemble, CannotStart }, { effortOf, modeOf }, { readLine }, { resolveHome }, { join }, { realpathSync }] = await Promise.all([
    import("../space/harness/assemble.ts"),
    import("../space/harness/engine.ts"),
    import("../space/harness/protocol.ts"),
    import("../space/workspace.ts"),
    import("node:path"),
    import("node:fs"),
  ]);

  const { env } = process;
  let last: Line | undefined;
  let written: Promise<unknown> = Promise.resolve();
  const print = (text: string) => {
    written = new Promise((resolve) => process.stdout.write(text, resolve));
  };
  const out = (line: Line) => {
    if (line.type === "result") last = line;
    if (output === "stream-json") print(`${JSON.stringify(line)}\n`);
  };
  const again = (name: keyof typeof SPEC): string[] => {
    const value = f[name as keyof typeof f];
    return value === undefined ? [] : value === true ? [`--${name}`] : (Array.isArray(value) ? value : [value]).flatMap((v) => [`--${name}`, String(v)]);
  };

  let harness: Awaited<ReturnType<typeof assemble>>;
  try {
    const mode = f["dangerously-skip-permissions"] ? "bypassPermissions" : f["permission-mode"];
    const allowed = ruleList([...(f.allowedTools ?? []), ...(f["allowed-tools"] ?? [])]);
    const refused = ruleList([...(f.disallowedTools ?? []), ...(f["disallowed-tools"] ?? [])]);
    const tools = ruleList(f.tools);
    const effort = effortOf(f.effort);
    harness = await assemble({
      home: env.SPACE_HARNESS_HOME || join(resolveHome(env), "harness"),
      cwd: realpathSync(process.cwd()),
      env,
      version: await readVersion(),
      ...(f.model ? { model: f.model } : {}),
      ...(effort ? { effort } : {}),
      ...(mode ? { mode: modeOf(mode) } : {}),
      ...(f["session-id"] ? { sessionId: f["session-id"] } : {}),
      ...(f.resume ? { resume: f.resume } : f.continue ? { resume: { latest: true as const } } : {}),
      ...(f["fork-session"] ? { fork: true } : {}),
      ...(f["resume-session-at"] ? { resumeAt: f["resume-session-at"] } : {}),
      ...(f["no-session-persistence"] ? { keep: false } : {}),
      ...(f["add-dir"] ? { dirs: f["add-dir"].map((d) => real(d, realpathSync)) } : {}),
      ...(allowed ? { allowedTools: allowed } : {}),
      ...(refused ? { disallowedTools: refused } : {}),
      ...(tools ? { tools } : {}),
      ...(f.settings ? { settings: f.settings } : {}),
      ...(f["mcp-config"] ? { mcpConfigs: f["mcp-config"] } : {}),
      ...(f["strict-mcp-config"] ? { strictMcp: true } : {}),
      ...(f["append-system-prompt"] ? { append: f["append-system-prompt"] } : {}),
      ...(f["system-prompt"] ? { replace: f["system-prompt"] } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      asks: prompter === "stdio",
      partial: Boolean(f["include-partial-messages"]),
      replays: Boolean(f["replay-user-messages"]),
      childArgs: (["allowedTools", "allowed-tools", "disallowedTools", "disallowed-tools", "tools", "settings", "mcp-config", "strict-mcp-config", "add-dir"] as const).flatMap(again),
      out,
      note: (text) => console.error(`space harness: ${text}`),
    });
  } catch (e) {
    if (e instanceof CannotStart || e instanceof UsageError) return fail(e.message, EXIT.failed);
    return fail(e instanceof Error ? e.message : String(e), EXIT.failed);
  }
  const { engine } = harness;

  // A signal, or a reader that is gone: what runs is stopped. The end of stdin only says that nobody writes any more.
  let stopped: number | undefined;
  const halt = Promise.withResolvers<void>();
  const stop = (code: number) => {
    stopped ??= code;
    halt.resolve();
  };
  process.on("SIGINT", () => stop(130)).on("SIGTERM", () => stop(143)).on("SIGHUP", () => stop(129));
  process.stdout.on("error", () => stop(EXIT.failed));

  const work = async () => {
    if (input === "text") engine.say({ raw: prompt, content: [{ type: "text", text: prompt }] });
    else {
      await readInput(engine, readLine, (text) => fail(text));
      engine.closeInput();
      // Its driver was killed, not only done with it: nobody reads what comes, and another process may go on with the
      // conversation. As a terminal that closes. (Windows tells nothing of a parent that is gone.)
      setInterval(() => process.ppid !== parent && stop(129), PARENT_LOOK_MS).unref();
    }
    await finish(engine);
  };
  await Promise.race([work(), halt.promise]);
  await harness.close();

  if (output === "json" && last) print(`${JSON.stringify(last)}\n`);
  if (output === "text" && engine.last?.text) print(`${engine.last.text}\n`);
  if (stopped === undefined) await written;
  else await Promise.race([written, Bun.sleep(200)]);
  return stopped ?? (engine.last && !engine.last.ok ? EXIT.failed : EXIT.ok);
}

/** Every line of stdin until it closes. A line that is no protocol is left out, with a word on stderr. */
async function readInput(engine: Engine, readLine: typeof import("../space/harness/protocol.ts").readLine, complain: (text: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  const take = (text: string) => {
    if (!text.trim()) return;
    let line;
    try {
      line = readLine(text);
    } catch (e) {
      return complain(e instanceof Error ? e.message : String(e));
    }
    if (line.type === "user") engine.say({ raw: line.raw, content: line.content });
    else if (line.type === "control_response") engine.answer(line);
    else if (line.type === "control_request") void engine.control(line);
  };
  for await (const chunk of process.stdin as AsyncIterable<Uint8Array>) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop()!;
    for (const line of lines) take(line);
  }
  take(rest + decoder.decode());
}

/** Until the conversation has nothing left to do: agents in the background report and wake it, a command gets a moment. */
async function finish(engine: Engine): Promise<void> {
  for (let idleSince = 0; ; ) {
    await engine.idle();
    if (!engine.jobsRun()) return;
    const now = performance.now();
    idleSince ||= now;
    const left = idleSince + COMMAND_GRACE_MS - now;
    if (!engine.agentsRun() && left <= 0) return;
    await engine.change(engine.agentsRun() ? 60_000 : left);
  }
}

function real(dir: string, realpath: (path: string) => string): string {
  try {
    return realpath(dir);
  } catch {
    return dir;
  }
}

/** For the CLI's lists; `main.ts` calls `runHarness` itself. */
export const harnessNoun: Noun = {
  name: "harness",
  summary: "ai-space's own agent over stdio, with Claude Code's flags: -p [PROMPT]; what the Space harness runtime starts",
  self: true,
  verbs: { harness: { usage: "-p [PROMPT] [flags]", summary: "answer a message, or a conversation in stream-json", run: (_ctx, argv) => runHarness(argv) } },
  defaultVerb: "harness",
};
