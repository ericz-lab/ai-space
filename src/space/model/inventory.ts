import { join } from "node:path";
import type { ManagerGuard } from "../auth/manager.ts";
import { writeFileAtomic } from "../host-fs.ts";
import { RUNTIMES_FILE, parseRuntimesYaml } from "../runtimes/config.ts";
import { addRuntimeText } from "../runtimes/edit.ts";
import type { RuntimeRegistry } from "../runtimes/registry.ts";
import type { RuntimeSpec, RuntimesConfig } from "../runtimes/types.ts";
import { AGENT_CLIS, type HealthCell, type RuntimeHealth } from "./health.ts";
import { bodyFields } from "../decode.ts";

/**
 * Which agent CLIs each machine has (docs/model-machines.md#inventory): this space, every
 * `machines:` login, and each peer as its snapshot reports itself. A CLI is listed whether or not a
 * runtime uses it, so the operator sees what is there; one found here that no runtime uses can be
 * added to `runtimes.yaml` from the panel. A peer's row is read-only: it is changed on the peer.
 *
 *   GET  /api/model/inventory          { ok, machines: MachineInventory[] }
 *   POST /api/model/status/probe       probe every runtime and CLI again now, refresh the peers; answers as GET
 *   POST /api/model/runtimes {kind}    add the CLI found here as a runtime in runtimes.yaml (operator only);
 *                                      { ok, runtime }: it is offered at once
 * On this space's own row a CLI's `pending` names the runtimes of its kind runtimes.yaml has and
 * this space does not run yet (written there by hand, waiting for a restart).
 * The inventory's `gatewayRuntimes` names the runtimes through the built-in model gateway.
 */

export type CliEntry = {
  /** The command: claude, codex, dsh. */
  cli: string;
  kind: string;
  installed?: boolean;
  signedIn?: boolean;
  version?: string;
  /** Where it was found; only on this space's own row. */
  path?: string;
  detail?: string;
  checkedAt?: string;
  /** A runtime of this kind runs here. */
  configured: boolean;
  /** Those runtimes, by name. */
  runtimes: string[];
  /** Runtimes of this kind whose own command is not there, while the CLI is here at another path (`path`): none of them runs it. Only on this space's own row. */
  misplaced?: string[];
  /** Runtimes of this kind runtimes.yaml has and this space does not run yet: added, waiting for a restart. Only on this space's own row. */
  pending?: string[];
};

export type MachineInventory = {
  /** "" for this space, else the `machines:` or peer name. */
  machine: string;
  via: "local" | "ssh" | "peer";
  /** False when the ssh login failed. */
  reachable?: boolean;
  /** A peer that does not answer: its row is its last snapshot. */
  stale?: boolean;
  /** A peer that runs an older ai-space, whose snapshot has no inventory. */
  old?: boolean;
  clis: CliEntry[];
};

const pick = (c: HealthCell | undefined): Partial<CliEntry> => {
  if (!c) return {};
  const out: Partial<CliEntry> = {};
  for (const k of ["installed", "signedIn", "version", "path", "detail", "checkedAt"] as const) if (c[k] !== undefined) (out as Record<string, unknown>)[k] = c[k];
  return out;
};

/**
 * One machine's row from this side's probes: a configured runtime's own cell first (its own command), the discovery
 * for the rest. Where this space's runtimes of a kind all name a command that is not there and the CLI is at another
 * path, the row tells the CLI that is here, as one no runtime uses yet: it can be signed in to and added.
 */
export function machineRow(health: RuntimeHealth, runtimes: RuntimeRegistry, machine: string, via: "local" | "ssh"): MachineInventory {
  const cells = health.list().filter((c) => c.machine === machine);
  const found = health.discovered().filter((c) => c.machine === machine);
  const clis = AGENT_CLIS.map(({ cli, kind }): CliEntry => {
    // Here, a runtime whose answers go over its own ssh still chats here; a `machines:` login runs every runtime of these kinds.
    const names = runtimes.list().filter((r) => r.kind === kind).map((r) => r.name);
    const cellsOf = cells.filter((c) => names.includes(c.runtime) && c.installed !== undefined);
    const own = cellsOf.find((c) => c.installed) ?? cellsOf[0];
    const discovered = found.find((c) => c.runtime === cli);
    if (via === "local" && own?.installed === false && discovered?.installed && discovered.path) return { cli, kind, configured: false, runtimes: [], misplaced: names, ...pick(discovered) };
    const entry: CliEntry = { cli, kind, configured: names.length > 0, runtimes: names, ...pick(own ?? discovered) };
    if (!entry.version && discovered?.version) entry.version = discovered.version;
    if (!entry.path && discovered?.path) entry.path = discovered.path;
    return entry;
  });
  const unreachable = [...cells, ...found].some((c) => c.reachable === false);
  return { machine, via, ...(unreachable ? { reachable: false } : {}), clis };
}

/** This space's own row as a peer hands it to a hub: no paths, nothing the hub could act on. */
export function peerRow(health: RuntimeHealth, runtimes: RuntimeRegistry): MachineInventory {
  const row = machineRow(health, runtimes, "", "local");
  return { ...row, clis: row.clis.map(({ path: _, ...c }) => c) };
}

/** This space's own row with each CLI's runtimes that runtimes.yaml (`file`) has and the registry does not run yet. */
export function withPending(row: MachineInventory, runtimes: RuntimeRegistry, file: RuntimesConfig | undefined): MachineInventory {
  if (!file) return row;
  const running = new Set(runtimes.list().map((r) => r.name));
  return {
    ...row,
    clis: row.clis.map((c) => {
      const pending = file.runtimes.filter((r) => r.kind === c.kind && !running.has(r.name)).map((r) => r.name);
      return pending.length ? { ...c, pending } : c;
    }),
  };
}

export type InventoryOptions = {
  health: RuntimeHealth;
  runtimes: RuntimeRegistry;
  /** Each peer: its name, whether it answers, and the inventory its snapshot carries. */
  peers: () => { machine: string; stale: boolean; inventory?: MachineInventory }[];
  /** Probe every runtime and CLI here again, and refresh the peers' snapshots. */
  probe: () => Promise<void>;
  /** A runtime was added while ai-space runs: give it a status and its tiers before it is offered. */
  onRuntimeAdded?: (spec: RuntimeSpec) => Promise<void>;
  /** The workspace, where runtimes.yaml lives. */
  home: string;
  /** Operator token; with the owner's session it is who may change runtimes.yaml. */
  /** The Space's manager only (auth/manager.ts). */
  manager: ManagerGuard;
  env?: Record<string, string | undefined>;
};

export function inventory(opts: Pick<InventoryOptions, "health" | "runtimes" | "peers">): MachineInventory[] {
  const rows = [machineRow(opts.health, opts.runtimes, "", "local"), ...opts.runtimes.machineList().map((m) => machineRow(opts.health, opts.runtimes, m.name, "ssh"))];
  for (const p of opts.peers()) {
    rows.push(p.inventory ? { ...p.inventory, machine: p.machine, via: "peer", ...(p.stale ? { stale: true } : {}), clis: p.inventory.clis.map(({ path: _, ...c }) => c) } : { machine: p.machine, via: "peer", ...(p.stale ? { stale: true } : {}), old: true, clis: [] });
  }
  return rows;
}

// Response.json, not http.ts: its content-type is application/json;charset=utf-8, so moving would change these answers' headers.
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export function createInventoryRoutes(opts: InventoryOptions) {
  const env = opts.env ?? process.env;
  const runtimesFile = join(opts.home, RUNTIMES_FILE);
  /** runtimes.yaml as it is now, or undefined when there is none or it does not parse. */
  const fileConfig = async (): Promise<RuntimesConfig | undefined> => {
    const f = Bun.file(runtimesFile);
    if (!(await f.exists())) return undefined;
    try {
      return parseRuntimesYaml(await f.text(), env).config;
    } catch {
      return undefined;
    }
  };
  // Runtimes through the built-in model gateway: Settings → Models names them and links to Settings → Model gateway.
  const gatewayRuntimes = () => opts.runtimes.list().filter((r) => {
    const spec = opts.runtimes.spec(r.name);
    return spec && (spec.kind === "claude-code" || spec.kind === "anthropic-api") && spec.gateway === "space";
  }).map((r) => r.name);
  const list = async () => {
    const file = await fileConfig();
    // The first row is this space's own: there a runtime added to the file shows as waiting for a restart.
    const [local, ...rest] = inventory(opts);
    return json({ ok: true, machines: [withPending(local!, opts.runtimes, file), ...rest], gatewayRuntimes: gatewayRuntimes() });
  };
  return {
    "/api/model/inventory": { GET: list },
    "/api/model/status/probe": {
      POST: async (req: Request) => {
        const no = await opts.manager(req);
        if (no) return no;
        await opts.probe();
        return list();
      },
    },
    "/api/model/runtimes": {
      POST: async (req: Request) => {
        const no = await opts.manager(req);
        if (no) return no;
        const body = await bodyFields(req);
        const known = AGENT_CLIS.find((c) => c.kind === body?.kind);
        if (!known) return json({ ok: false, error: `kind must be one of ${AGENT_CLIS.map((c) => c.kind).join(", ")}` }, 400);
        // Only what this space found itself: the path comes from its own probe, never from the request.
        const row = machineRow(opts.health, opts.runtimes, "", "local").clis.find((c) => c.kind === known.kind)!;
        if (row.configured) return json({ ok: false, error: `a ${known.cli} runtime is already configured (${row.runtimes.join(", ")})` }, 409);
        if (row.installed !== true || !row.path) return json({ ok: false, error: `${known.cli} was not found on this machine; install it, then check again` }, 409);
        const file = join(opts.home, RUNTIMES_FILE);
        const f = Bun.file(file);
        let next: { text: string; name: string };
        try {
          next = addRuntimeText((await f.exists()) ? await f.text() : undefined, { cli: known.cli, kind: known.kind, path: row.path, ...(row.misplaced ? { beside: row.misplaced } : {}) }, env);
        } catch (e) {
          return json({ ok: false, error: (e as Error).message }, 409);
        }
        const spec = parseRuntimesYaml(next.text, env).config.runtimes.find((r) => r.name === next.name)!;
        await writeFileAtomic(file, next.text);
        opts.runtimes.add(spec);
        await opts.onRuntimeAdded?.(spec);
        return json({ ok: true, runtime: next.name });
      },
    },
  };
}
