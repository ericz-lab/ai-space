import { join } from "node:path";

/**
 * Stand-ins for the claude CLI (`-p --output-format stream-json`) in the agents tests, kept in the
 * repository rather than written into each test's scratch directory.
 *
 *   `echo`   (agents.test.ts, sessions.test.ts) prints the message (on stdin) and its arguments back; the
 *            message `crash` exits 3, `slow` answers after 250 ms, `env NAME` answers NAME's value in its
 *            environment (`env NAME=<unset>` without one); a fork reports a session of its own
 *   `parts`  (runs.test.ts) the message is `<verb> <file> <count>`: `count` parts (3 by default)
 *            60 ms apart; `hang` writes its pid to `file` and never ends; `ticks` writes
 *            `finished` to `file` once the parts are out
 */
export const fakeChatBin = (which: "echo" | "parts"): string[] => [process.execPath, import.meta.path, which];

/**
 * Bun's flag that keeps a stand-in from reading the `.env` of the directory it starts in, as the real
 * CLI (not a Bun program) would not: a file given with `--env-file` replaces the default ones, and
 * this one is empty. Not `--no-env-file`, which Bun 1.3.0 (CI's version before 1.4.5) ignores.
 */
export const NO_DOTENV = `--env-file=${join(import.meta.dir, "testing-no.env")}`;

/** A stand-in's command line (`fakeChatBin`, `standinCliBin`) that does not read a `.env`. */
export const withoutDotenv = ([bun, ...rest]: string[]): string[] => [bun!, NO_DOTENV, ...rest];

const out = (o: unknown) => console.log(JSON.stringify(o));

async function echo(args: string[]): Promise<void> {
  let msg = await new Response(Bun.stdin.stream()).text();
  if (args.includes("--input-format")) {
    const input = JSON.parse(msg);
    msg = JSON.stringify(input.message.content);
  }
  const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : "";
  // A fork (`--fork-session`) is a session of its own.
  const sid = args.includes("--fork-session") ? "cafe00f0-0000-4000-8000-000000000000" : resume ? "cafe0002-0000-4000-8000-000000000000" : "cafe0001-0000-4000-8000-000000000000";
  if (msg === "crash") {
    console.error("boom");
    process.exit(3);
  }
  if (msg === "slow") await new Promise((r) => setTimeout(r, 250));
  const envName = /^"?env ([A-Z_][A-Z0-9_]*)"?$/.exec(msg)?.[1];
  if (envName) msg = `env ${envName}=${process.env[envName] ?? "<unset>"}`;
  out({ type: "system", subtype: "init", session_id: sid, model: "fake", cwd: process.cwd() });
  out({ type: "assistant", message: { content: [{ type: "text", text: "echo " + msg + " | " + args.slice(2).filter((a) => a.startsWith("--")).join(" ") + " | prompt=" + (args[args.indexOf("--append-system-prompt") + 1] ?? "").slice(0, 40) + " | cwd=" + process.cwd() }] } });
  out({ type: "result", session_id: sid, is_error: false });
}

async function parts(): Promise<void> {
  const msg = await new Response(Bun.stdin.stream()).text();
  const [verb, file, count] = msg.split(" ");
  out({ type: "system", subtype: "init", session_id: "cafe0003-0000-4000-8000-000000000000", model: "fake" });
  if (verb === "hang") {
    await Bun.write(file!, String(process.pid));
    await new Promise(() => {});
  }
  for (let i = 1; i <= Number(count ?? 3); i++) {
    await new Promise((r) => setTimeout(r, 60));
    out({ type: "assistant", message: { content: [{ type: "text", text: "part " + i }] } });
  }
  if (verb === "ticks") await Bun.write(file!, "finished");
  out({ type: "result", session_id: "cafe0003-0000-4000-8000-000000000000", is_error: false });
}

if (import.meta.main) {
  const [which, ...args] = process.argv.slice(2);
  if (which === "echo") await echo(args);
  else await parts();
}
