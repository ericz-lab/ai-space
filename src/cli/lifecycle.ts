import { codexUpgrade } from "../space/runtimes/codex-upgrade.ts";
import { EXTENSIONS, EXTENSION_TITLES, type Extension } from "./setup/extensions.ts";
import { SetupAborted, realDeps, runSetup, terminalIO } from "./setup/setup.ts";
import { resolveHome } from "../space/workspace.ts";
import { initWorkspace } from "../space/workspace-init.ts";
import { noMore, parseArgs } from "./args.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";
import { takeExtraCa } from "../space/extra-ca.ts";
import { WorkspaceBusy, acquireWorkspaceLock } from "../space/instance.ts";
import { readVersion } from "../space/version.ts";
import { EDITION } from "../space/identity.ts";

/**
 * The commands that work with no ai-space running, or that start it:
 * `init`, `install-defaults`, `setup`, `start`. What `src/index.ts` did
 * before the CLI, unchanged.
 */

const init = (installDefaults: boolean) => async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  await initWorkspace(resolveHome(ctx.io.env), ctx.io.env, { installDefaults, log: (l) => ctx.io.err(`[space] ${l}`) });
  return 0;
};

const setup = (only?: Extension) => async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const { ws } = await ctx.workspace();
  try {
    await runSetup(realDeps(terminalIO(), ws), only ? { only } : {});
  } catch (e) {
    if (!(e instanceof SetupAborted)) throw e;
    ctx.io.err("\n[space] setup: input closed before the end; nothing written");
    return 1;
  }
  return 0;
};

const start = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  if (!ctx.boot) throw new UsageError("start is only available through the entry point (bun src/index.ts)");
  const launched = { ...process.env };
  const { ws, config } = await ctx.workspace();
  takeExtraCa(launched, process.env, (l) => ctx.io.err(`[space] ${l}`));
  // One service per workspace: a second one would run a second scheduler on the same data (src/space/instance.ts).
  try {
    await acquireWorkspaceLock(ws.run, ws.home, { port: config.port, edition: EDITION, version: await readVersion() });
  } catch (e) {
    if (e instanceof WorkspaceBusy) return ctx.io.err(`[space] ${e.message}`), 1;
    throw e;
  }
  await ctx.boot(ws, config);
  // boot serves until a signal ends the process; the exit code is the process's.
  return await new Promise<number>(() => {});
};

const upgradeCodex = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { "dry-run": { kind: "bool" }, "no-update": { kind: "bool" }, "no-restart": { kind: "bool" } });
  noMore(positional, 0);
  const { ws } = await ctx.workspace();
  const r = await codexUpgrade({ home: ws.home, dryRun: flags["dry-run"], skipUpdate: flags["no-update"], restart: !flags["no-restart"], log: (l) => ctx.io.err(`[space] codex: ${l}`) });
  for (const f of r.failures) ctx.io.err(`[space] codex: ${f}`);
  return r.failures.length ? 1 : 0;
};

export const lifecycleNouns: Noun[] = [
  { name: "init", summary: "create the workspace, clone the default apps, link the skills, and exit", defaultVerb: "run", verbs: { run: { usage: "", summary: "create ~/.ai-space (SPACE_HOME) and what a first boot needs", run: init(false) } } },
  { name: "install-defaults", summary: "run the default apps' own installers, once ai-space is up", defaultVerb: "run", verbs: { run: { usage: "", summary: "each default app's deploy/install.sh", run: init(true) } } },
  {
    name: "setup",
    summary: "interactive walk-through that fills the workspace .env: the basic install, then optional extensions",
    defaultVerb: "run",
    verbs: {
      run: { usage: "", summary: "the basic install (tools, core, services), then offers the extensions; restarts the unit", run: setup() },
      ...Object.fromEntries(EXTENSIONS.map((ext) => [ext, { usage: "", summary: EXTENSION_TITLES[ext], run: setup(ext) }])),
    },
  },
  { name: "codex-upgrade", summary: "update the Codex CLI; its catalogue gives each codex tier the newest model", defaultVerb: "run", verbs: { run: { usage: "[--dry-run] [--no-update] [--no-restart]", summary: "codex update on every machine a codex runtime uses, a probe of each tier's model, then restart", run: upgradeCodex } } },
  { name: "start", summary: "boot: ensure the workspace, sync the apps, serve the Space API", defaultVerb: "run", verbs: { run: { usage: "", summary: "what the unit runs", run: start } } },
];
