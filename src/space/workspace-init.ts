import { homedir } from "node:os";
import { join } from "node:path";
import { loadSupervisor } from "./config.ts";
import { SHARED_SKILLS } from "./paths.ts";
import { cloneDefaultApps, describeInstalls, installDefaultApps, newPackagePort, newWorkspaceEnv, parseDefaultApps } from "./defaults.ts";
import { freePort, portFree } from "./free-port.ts";
import { portOf } from "./port.ts";
import { RUNTIMES_FILE } from "./runtimes/config.ts";
import { RUNTIME_ENV, type Runtimes, findRuntimes, renderRuntimesYaml } from "./runtimes/discover.ts";
import { loadRouterConfig, renderCaddyfile } from "./router/index.ts";
import { describeSkillLinks, linkSkills } from "./skills.ts";
import { discoverApps, ensureWorkspace, readWorkspaceEnv } from "./workspace.ts";

/**
 * What `space init` and `space install-defaults` do to a workspace (docs/install.md#a-new-workspace):
 * create it, with a new `.env` and `runtimes.yaml` when it has none, clone the default apps (or run
 * their installers), link the skills, and give the router a Caddyfile to start from. Each step is
 * reported through `log`, one line each.
 */

/** How `init` looks for the agent CLIs of a new workspace; tests replace it. */
export const initDeps = { findRuntimes: (env: Record<string, string | undefined>) => findRuntimes(env, env.HOME?.trim() || homedir()) };

/**
 * A new workspace (`init` creates its `.env`) starts usable without editing anything
 * (docs/install.md#a-new-workspace): the `.env` gets `newWorkspaceEnv`'s defaults, and
 * `runtimes.yaml` the agent CLIs found on this machine, when the workspace has no such file and
 * the environment names no runtime.
 */
async function newWorkspace(home: string, env: Record<string, string | undefined>): Promise<{ envText: string; looked: boolean; runtimes?: { text: string; found: string[] } }> {
  let runtimes: { text: string; found: string[] } | undefined;
  const wanted = !RUNTIME_ENV.some((k) => env[k]?.trim()) && !(await Bun.file(join(home, RUNTIMES_FILE)).exists());
  if (wanted) {
    const r: Runtimes = await initDeps.findRuntimes(env);
    const text = renderRuntimesYaml(r, ["# Written by init for this new workspace: the agent CLIs found on this machine (docs/runtimes.md).", "# Edit freely; init writes this file only when it creates the workspace's .env."]);
    if (text) runtimes = { text, found: (Object.keys(r) as (keyof Runtimes)[]).filter((k) => r[k]) };
  }
  // SPACE_MODEL_DEFAULT's built-in `sonnet` names a Claude model; without Claude Code the default runtime's tier stands in for it.
  // Skip when only agy was found: agy-cli has no `complete` capability so runtimes.yaml leaves `default:` unset.
  const modelDefault = runtimes && !runtimes.found.includes("claude") && runtimes.found.some((k) => k !== "agy") ? "junior" : undefined;
  return { envText: newWorkspaceEnv(env, { packagePort: newPackagePort(env, portFree, freePort), modelDefault }), looked: wanted, runtimes };
}

/**
 * `init` (`installDefaults` false): the workspace at `home`, its default apps cloned, the skills
 * linked, the router's Caddyfile. `install-defaults` (true): the default apps' installers, nothing else.
 */
export async function initWorkspace(home: string, processEnv: Record<string, string | undefined>, opts: { installDefaults: boolean; log: (line: string) => void }): Promise<void> {
  const { installDefaults, log } = opts;
  let fresh: Awaited<ReturnType<typeof newWorkspace>> | undefined;
  const newEnv = installDefaults ? undefined : async () => (fresh = await newWorkspace(home, processEnv)).envText;
  const { ws, created, updated } = await ensureWorkspace(home, processEnv, { newEnv });
  for (const p of created) log(`created ${p}`);
  for (const p of updated) log(`regenerated ${p}`);
  if (fresh?.runtimes) {
    await Bun.write(join(ws.home, RUNTIMES_FILE), fresh.runtimes.text);
    log(`runtimes: wrote ${join(ws.home, RUNTIMES_FILE)} with ${fresh.runtimes.found.join(", ")}`);
  } else if (fresh?.looked) log("runtimes: no agent CLI found (claude, codex, dsh, agy); add one later in Settings, Models");
  // Default apps (src/space/defaults.ts): SPACE_DEFAULT_APPS from the environment or the workspace .env.
  // `init` clones them; `install-defaults` runs their installers after boot, when their space.env exists.
  const env = { ...(await readWorkspaceEnv(ws)), ...processEnv };
  try {
    const apps = parseDefaultApps(env);
    const say = (l: string) => log(`default apps: ${l}`);
    const reports = installDefaults ? await installDefaultApps(ws, apps, { log: say, supervisor: loadSupervisor(env) }) : await cloneDefaultApps(ws, apps, { log: say });
    log(`default apps: ${describeInstalls(reports)}`);
  } catch (e) {
    log(`default apps: ${(e as Error).message}`);
  }
  if (installDefaults) return;
  log(`skills: ${describeSkillLinks(await linkSkills(ws.home, SHARED_SKILLS, await discoverApps(ws)))}`);
  // With the router on, the caddy unit needs a file to start from before any app exists.
  const router = loadRouterConfig(env).config;
  const caddyfile = join(ws.run, "Caddyfile");
  if (router.backend === "caddy" && !(await Bun.file(caddyfile).exists())) {
    await Bun.write(caddyfile, renderCaddyfile([], { port: router.port, socket: join(ws.run, "caddy.sock"), logDir: join(ws.logs, "router"), spacePort: portOf(env), fallback: router.fallback }));
    log(`router: wrote ${caddyfile} with no routes yet; the caddy unit can start`);
  }
  log(`workspace ready at ${ws.home}`);
}
