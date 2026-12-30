import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { NO_DOTENV } from "../agents/testing-chat.ts";
import { claudeProjectDir } from "../runtimes/transcripts.ts";

/**
 * A stand-in for an interactive agent CLI in a terminal (docs/develop.md#chat-or-cli), for tests and
 * the isolated Server: `claude [--resume <sid> | --session-id <id>] …` or `codex [resume <sid>] …`,
 * started as `bun testing-cli.ts claude|codex <the CLI's arguments>`.
 *
 * It prints a prompt and reads lines. Each line is a turn: the person's words and `echo: <words>`
 * appended to the conversation's record where the real CLI keeps it (Claude Code:
 * `$HOME/.claude/projects/<dir>/<sid>.jsonl`; Codex: `$CODEX_HOME/sessions/<date>/rollout-…-<sid>.jsonl`
 * with its `session_meta`). `/exit`, or Ctrl-C twice within two seconds, ends it with 0, as both
 * CLIs do at their prompt. `STANDIN_NEW_ID=1` writes a resumed conversation under a new id, as a
 * CLI that renames one, or a person's `/clear`, would. Like Claude Code it notes the conversation it is in
 * (`$HOME/.claude/sessions/<pid>.json`) while it runs. `STANDIN_REPORT=<file>` writes its arguments, directory and the
 * variables a test checks there first. `STANDIN_STUBBORN=1` ignores Ctrl-C (a CLI busy or hung), so
 * only a signal ends it.
 */

/** The stand-in's command line, for a runtime's `bin` (Bun without reading a `.env`, as the real CLI would not). */
export function standinCliBin(which: "claude" | "codex"): string[] {
  return [process.execPath, NO_DOTENV, import.meta.path, which];
}

async function main(): Promise<void> {
  const [which = "claude", ...args] = process.argv.slice(2);
  const arg = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const resumed = which === "codex" ? (args[0] === "resume" ? args[1] : undefined) : arg("--resume");
  const given = which === "codex" ? undefined : arg("--session-id");
  const sid = resumed && process.env.STANDIN_NEW_ID !== "1" ? resumed : (given ?? crypto.randomUUID());
  const cwd = (() => {
    try {
      return realpathSync(process.cwd());
    } catch {
      return process.cwd();
    }
  })();

  if (process.env.STANDIN_REPORT) {
    const pick = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "SPACE_AGENT_ID", "STANDIN_PROBE_TOKEN", "TERM"];
    mkdirSync(dirname(process.env.STANDIN_REPORT), { recursive: true });
    await Bun.write(process.env.STANDIN_REPORT, JSON.stringify({ argv: args, cwd, sid, pid: process.pid, env: Object.fromEntries(pick.map((k) => [k, process.env[k] ?? null])) }));
  }

  const home = homedir();
  const started = new Date();
  const stamp = started.toISOString().slice(0, 19).replace(/:/g, "-");
  const day = [String(started.getFullYear()), String(started.getMonth() + 1).padStart(2, "0"), String(started.getDate()).padStart(2, "0")];
  const record =
    which === "codex"
      ? join(process.env.CODEX_HOME || join(home, ".codex"), "sessions", ...day, `rollout-${stamp}-${sid}.jsonl`)
      : join(home, ".claude", "projects", claudeProjectDir(cwd), `${sid}.jsonl`);

  async function write(lines: unknown[]): Promise<void> {
    await mkdir(dirname(record), { recursive: true });
    const exists = await Bun.file(record).exists();
    const head = which === "codex" && !exists ? [{ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: sid, cwd } }] : [];
    await appendFile(record, [...head, ...lines].map((l) => `${JSON.stringify(l)}\n`).join(""));
  }

  async function turn(text: string): Promise<void> {
    const at = new Date().toISOString();
    if (which === "codex") {
      await write([
        { timestamp: at, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
        { timestamp: at, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `echo: ${text}` }] } },
      ]);
    } else {
      await write([
        { type: "user", timestamp: at, sessionId: sid, cwd, message: { role: "user", content: text } },
        { type: "assistant", timestamp: at, sessionId: sid, cwd, message: { role: "assistant", content: [{ type: "text", text: `echo: ${text}` }] } },
      ]);
    }
    process.stdout.write(`echo: ${text}\r\n`);
  }

  if (which === "claude") {
    const note = join(home, ".claude", "sessions", `${process.pid}.json`);
    mkdirSync(dirname(note), { recursive: true });
    await Bun.write(note, JSON.stringify({ pid: process.pid, sessionId: sid, cwd, startedAt: started.getTime() }));
    process.on("exit", () => rmSync(note, { force: true }));
  }

  let lastInterrupt = 0;
  process.on("SIGINT", () => {
    if (process.env.STANDIN_STUBBORN === "1") return;
    const now = Date.now();
    if (now - lastInterrupt < 2_000) process.exit(0);
    lastInterrupt = now;
    process.stdout.write("\r\nPress Ctrl-C again to exit\r\n> ");
  });

  process.stdout.write(`stand-in ${which} ${resumed ? `resuming ${resumed}` : `new ${sid}`}\r\n> `);
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    rest += decoder.decode(r.value, { stream: true });
    // A raw terminal sends Ctrl-C as a byte.
    if (rest.includes("\x03")) {
      rest = rest.replaceAll("\x03", "");
      process.emit("SIGINT");
    }
    let nl: number;
    while ((nl = rest.search(/[\r\n]/)) >= 0) {
      const line = rest.slice(0, nl).trim();
      rest = rest.slice(nl + 1);
      if (line === "/exit") process.exit(0);
      if (line) await turn(line);
      process.stdout.write("> ");
    }
  }
  process.exit(0);
}

if (import.meta.main) await main();
