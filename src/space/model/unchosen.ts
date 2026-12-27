import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { baseRuntime } from "../agents/builtin.ts";
import { writeFileAtomic } from "../host-fs.ts";
import { RUNTIMES_FILE, parseRuntimesYaml } from "../runtimes/config.ts";
import { type AgentName, RUNTIME_ENV, type Runtimes, renderRuntimesYaml } from "../runtimes/discover.ts";
import { GATEWAY_RUNTIME, gatewayModelOf } from "../runtimes/gateway-models.ts";
import type { RuntimeRegistry } from "../runtimes/registry.ts";
import { AGENT_CLIS, type RuntimeHealth } from "./health.ts";

/**
 * What stands in where nobody chose (docs/runtimes.md#when-nobody-chose): the model of a call and of a
 * conversation that name none, and the runtimes of a workspace without a runtimes.yaml. A model saved in
 * Settings, one written with its runtime, and a runtimes.yaml that is there are never changed here.
 */

/** The model of an app's call that names none: Claude's built-in name means its tier where the default runtime is not Claude. */
export function appDefault(runtimes: RuntimeRegistry, model: string): string {
  const kind = runtimes.default?.kind;
  return model === "sonnet" && kind && kind !== "claude-code" && kind !== "anthropic-api" ? "junior" : model;
}

/**
 * The model of a conversation that names none. A bare name leaves the runtime open, usually to Claude Code. When a
 * probe found that one missing or signed out, the first runtime that can answer takes its place, else a model of the
 * gateway's; when nothing can, it stays, and the start page says what is missing.
 */
export function chatDefault(runtimes: RuntimeRegistry, model: string): string {
  if (model.includes("/")) return model;
  const usual = baseRuntime(runtimes, model);
  if (runtimes.usable(usual)) return model;
  const other = runtimes.list().find((r) => r.capabilities.chat && runtimes.usable(r.name));
  if (other) return `${other.name}/intermediate`;
  const usable = runtimes.gatewayChoices()?.models.filter((m) => !m.unavailable) ?? [];
  const usually = runtimes.gatewayTier("intermediate");
  return (usable.find((m) => m.model === usually) ?? usable[0])?.value ?? model;
}

/** A Develop session that names no model gets the gateway's own by name: that runtime has no tiers. */
export const withGatewayModel = <S extends { model: string | null; runtime: string | null }>(session: S, chat: string): S =>
  gatewayModelOf(chat) && !session.model && (!session.runtime || session.runtime === GATEWAY_RUNTIME) ? { ...session, model: chat } : session;

/** Whether the workspace's runtimes are only the built-in guess (`claude` on the PATH): no file, and nothing in the environment. */
export async function runtimesUnchosen(home: string, env: Record<string, string | undefined>): Promise<boolean> {
  return !RUNTIME_ENV.some((k) => env[k]?.trim()) && !(await Bun.file(join(home, RUNTIMES_FILE)).exists());
}

/** Whether a runtime of this Space ever answered or was signed in, kept in space.db: a restart does not forget it. */
export class RuntimeWorked {
  constructor(private readonly db: Database) {
    db.exec("CREATE TABLE IF NOT EXISTS runtime_worked (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)");
  }

  read(): boolean {
    return this.db.query("SELECT 1 FROM runtime_worked").get() !== null;
  }

  /** After a probe, or when what answered before is read at boot. */
  note(health: RuntimeHealth): void {
    if (health.list().some((c) => c.machine === "" && (c.signedIn || c.lastOkAt))) this.db.query("INSERT OR IGNORE INTO runtime_worked (id, at) VALUES (1, ?)").run(Date.now());
  }
}

/**
 * After a probe: a workspace whose guess does not answer, and that never had a runtime that did, gets the runtimes.yaml `init` would have written, once a
 * CLI found here is signed in, and runs it at once. So a CLI installed after ai-space needs no restart. A guess
 * that works is left alone, and so is one that was not probed yet. One that worked and is signed out now is too: signing
 * in again brings it back, and nothing here changes what the workspace runs meanwhile. The names it now runs, or undefined.
 */
export async function adoptFound(o: { home: string; env: Record<string, string | undefined>; health: RuntimeHealth; runtimes: RuntimeRegistry; worked: RuntimeWorked }): Promise<string[] | undefined> {
  o.worked.note(o.health);
  if (o.worked.read()) return undefined;
  const guess = o.health.get("", "claude");
  if (guess?.installed === undefined || (guess.installed && guess.signedIn !== false)) return undefined;
  const found: Runtimes = { claude: null, codex: null, dsh: null, agy: null };
  const signedIn = new Set<AgentName>();
  for (const c of o.health.discovered()) {
    const name = AGENT_CLIS.find((x) => x.cli === c.runtime)?.cli as AgentName | undefined;
    if (!name || c.machine !== "" || !c.installed || !c.path) continue;
    found[name] = c.path;
    if (c.signedIn) signedIn.add(name);
  }
  if (!signedIn.size || !(await runtimesUnchosen(o.home, o.env))) return undefined;
  const text = renderRuntimesYaml(found, ["# Written by ai-space once an agent CLI on this machine was signed in (docs/runtimes.md).", "# Edit freely; ai-space writes this file only when there is none."], signedIn)!;
  const { config } = parseRuntimesYaml(text, o.env);
  await writeFileAtomic(join(o.home, RUNTIMES_FILE), text);
  o.runtimes.reset(config);
  return config.runtimes.map((r) => r.name);
}
