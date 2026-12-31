import { lstat, mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { array, bodyFields, decode, decodeValue, integer, number, object, optional, record, string } from "../decode.ts";
import { writeFileAtomic } from "../host-fs.ts";
import { error, json } from "../http.ts";
import { hasNamedSecret } from "../secret-text.ts";
import { MEMORY_INDEX, isMemoryName, memoryMeta, refreshIndex } from "./memory.ts";

/**
 * The workspace memory on every machine of a Space (docs/app-spec.md#memory-on-several-machines). The memory
 * directory is per machine; the hub (a Space that lists peers) keeps one merged copy in its own directory and
 * brings each peer in line with it over the peer channel, every `SYNC_INTERVAL_MS`, beside its snapshot refresh.
 * Nothing goes over git or ssh: a peer serves four `/api/peer/memory` routes under the `memory` scope.
 *
 *   GET    /api/peer/memory           { ok, machine, files: [{ name, sha256, size }] }: the flat facts, not the index, not local/
 *   GET    /api/peer/memory/:file     { ok, name, text, sha256 }
 *   PUT    /api/peer/memory/:file     { text, base }: written only while the file's sha256 is still `base` ("" = absent), else 409
 *   DELETE /api/peer/memory/:file?base=sha256   the same condition
 *
 * What a round does, per peer and per file, against the hash both sides had after the last round (`bases`):
 *
 *   one side changed       its version goes to the other (a deletion too)
 *   both changed alike     nothing to do
 *   one changed, one deleted   the change wins (a deletion never destroys an edit)
 *   both changed apart     a conflict: the hub keeps its version under the name, the peer's goes in beside it as
 *                          `<name>-<peer>.md`, and both travel everywhere for the person to merge
 *
 * Before a file travels it is checked (`syncCheck`): one without `machine:` that names a home directory, a
 * loopback port, a known machine, a service unit, or anything that looks like a secret (that one even with
 * `machine:`) is held back, listed in `status().held` until the person fixes the file or approves that version.
 * `MEMORY.md` is generated on every machine (memory.ts `refreshIndex`), so it is never synced and never conflicts;
 * `local/` never leaves its machine. On the hub, each round that changed the directory is a git commit there.
 */

/** How often the hub syncs; its peers' snapshots refresh on the same period. */
export const SYNC_INTERVAL_MS = 30_000;
/** The largest file that travels; an agent's own writes are not limited the way the panel's are. */
export const SYNC_FILE_MAX_BYTES = 1024 * 1024;
/** How long one request to a peer may take. */
const PEER_TIMEOUT_MS = 15_000;

export const MEMORY_PEER_PATH = "/api/peer/memory";

export const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

// --- what may travel --------------------------------------------------------------------------------------

/** What makes a fact without `machine:` machine-specific: the reason, and the pattern that finds it. */
const MACHINE_PATTERNS: [string, RegExp][] = [
  ["a home directory (/home/…)", /\/home\/[^\s/]+/],
  ["a home directory (/Users/…)", /\/Users\/[^\s/]+/],
  ["a loopback port", /\b(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):\d{2,5}\b/i],
  ["a systemd unit", /\b(?:systemctl|journalctl)\b|\b[\w@.-]+\.(?:service|timer|socket)\b/],
  ["a LaunchAgent", /\b(?:LaunchAgents?|LaunchDaemons?|launchctl)\b|\b[\w.-]+\.plist\b/],
];

/** What looks like a secret: never travels, `machine:` or not. */
const SECRET_PATTERNS: [string, RegExp][] = [
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["an API key (sk-…)", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ["an AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["a Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ["a bearer token", /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/],
];

/**
 * Why `text` may not travel as it is ([] = it may). `machines` are the machine names this Space knows (the hub's and
 * its peers'): one named in a fact without `machine:` makes it machine-specific. Secrets are refused whatever the tag.
 */
export function syncCheck(text: string, machines: readonly string[]): string[] {
  const reasons: string[] = [];
  for (const [why, re] of SECRET_PATTERNS) if (re.test(text)) reasons.push(why);
  if (hasNamedSecret(text)) reasons.push("a secret assigned a value");
  if (memoryMeta(text.slice(0, 4096)).machine) return reasons;
  for (const [why, re] of MACHINE_PATTERNS) if (re.test(text)) reasons.push(`${why}, without machine:`);
  // A name of one or two letters would match ordinary words; those machines are not looked for.
  for (const m of new Set(machines.map((x) => x.toLowerCase()))) {
    if (m.length < 3) continue;
    const re = new RegExp(`(?<![\\w-])${m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");
    if (re.test(text)) reasons.push(`the machine name "${m}", without machine:`);
  }
  return reasons;
}

// --- one directory ----------------------------------------------------------------------------------------

/** One fact as the sync sees it. */
export type SyncFile = { name: string; sha256: string; size: number };

/** The facts that travel: flat `.md` plain files, not the index, not `local/`, not links. */
export async function syncFiles(dir: string): Promise<Map<string, SyncFile & { text: string }>> {
  const out = new Map<string, SyncFile & { text: string }>();
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return out;
  }
  for (const name of names.sort()) {
    if (!isMemoryName(name) || name === MEMORY_INDEX) continue;
    const st = await lstat(join(dir, name)).catch(() => null);
    if (!st?.isFile()) continue;
    const text = await Bun.file(join(dir, name)).text();
    out.set(name, { name, sha256: sha256(text), size: st.size, text });
  }
  return out;
}

/** Whether `name` is a fact that travels. */
const syncable = (name: string) => isMemoryName(name) && name !== MEMORY_INDEX;

/** The file's sha256 now, "" when it is absent. */
async function currentSha(dir: string, name: string): Promise<string> {
  const st = await lstat(join(dir, name)).catch(() => null);
  if (!st) return "";
  if (!st.isFile()) throw new Error(`${name} is not a plain file`);
  return sha256(await Bun.file(join(dir, name)).text());
}

/** Write (or with `text` undefined delete) a fact while its hash is still `base` ("" = absent); false when it is not. */
export async function putIfUnchanged(dir: string, name: string, base: string, text: string | undefined): Promise<boolean> {
  if (!syncable(name)) throw new Error(`not a synced memory file: ${name.slice(0, 120)}`);
  if ((await currentSha(dir, name)) !== base) return false;
  if (text === undefined) {
    if (base) await unlink(join(dir, name));
    return true;
  }
  if (new TextEncoder().encode(text).length > SYNC_FILE_MAX_BYTES) throw new Error(`${name} is larger than ${SYNC_FILE_MAX_BYTES / 1024} KB`);
  await mkdir(dir, { recursive: true });
  await writeFileAtomic(join(dir, name), text);
  return true;
}

// --- the peer side ----------------------------------------------------------------------------------------

type PeerHandler = (req: Request & { params: Record<string, string> }) => Promise<Response>;

/**
 * The peer side, for serve.ts `memory`: the workspace memory directory `dir` of this machine (`machine` is its
 * name, for the index it generates after a write). Only flat facts: no index, no `local/`, no path.
 */
export function createMemoryPeerRoutes(opts: { dir: string; machine: string }): Record<string, Partial<Record<"GET" | "PUT" | "DELETE", PeerHandler>>> {
  const { dir, machine } = opts;
  const named = (req: { params: Record<string, string> }) => {
    const name = req.params.file ?? "";
    if (!syncable(name)) throw new Error(`not a synced memory file: ${name.slice(0, 120)}`);
    return name;
  };
  const wrap = (h: PeerHandler): PeerHandler => async (req) => {
    try {
      return await h(req);
    } catch (e) {
      return error(400, (e as Error).message ?? String(e));
    }
  };
  const changed = async (ok: boolean, name: string) => {
    if (!ok) return error(409, `${name} changed here since the hub read it`, { headers: { "x-memory-sha256": await currentSha(dir, name) } });
    await refreshIndex(dir, machine);
    return json({ ok: true, name });
  };
  return {
    [MEMORY_PEER_PATH]: {
      GET: wrap(async () => json({ ok: true, machine, files: [...(await syncFiles(dir)).values()].map(({ name, sha256, size }) => ({ name, sha256, size })) })),
    },
    [`${MEMORY_PEER_PATH}/:file`]: {
      GET: wrap(async (req) => {
        const name = named(req);
        const st = await lstat(join(dir, name)).catch(() => null);
        if (!st?.isFile()) return error(404, `no memory file ${name}`);
        const text = await Bun.file(join(dir, name)).text();
        return json({ ok: true, name, text, sha256: sha256(text) });
      }),
      PUT: wrap(async (req) => {
        const name = named(req);
        const body = await bodyFields(req);
        if (typeof body?.text !== "string" || typeof body.base !== "string") return error(400, "text and base are required");
        return changed(await putIfUnchanged(dir, name, body.base, body.text), name);
      }),
      DELETE: wrap(async (req) => {
        const name = named(req);
        const base = new URL(req.url).searchParams.get("base") ?? "";
        if (!base) return error(400, "base is required");
        return changed(await putIfUnchanged(dir, name, base, undefined), name);
      }),
    },
  };
}

// --- the hub side -----------------------------------------------------------------------------------------

/** A peer as the sync reaches it: its name on the hub and a request to its `/api/peer/...` routes (client.ts `request`). */
export type MemoryPeer = {
  name: string;
  /** The peer's snapshot does not answer now: it is skipped this round and keeps its last line in the status. */
  down?: boolean;
  request: (path: string, init?: RequestInit & { headers?: Record<string, string> }) => Promise<Response>;
};

/** A file held back: who has it, which version, and why it may not travel. */
export type HeldFile = { file: string; from: string; sha256: string; reasons: string[]; at: number };
/** A conflict the sync kept both sides of: `file` holds the hub's version, `copy` the one of `machine`. */
export type MemoryConflict = { file: string; copy: string; machine: string; at: number };
const PEER_STATES = ["ok", "error", "not-granted", "unsupported"] as const;
/** How the last round went with one peer: `not-granted` (no memory scope there), `unsupported` (an older peer). */
export type PeerSyncState = { name: string; state: (typeof PEER_STATES)[number]; error?: string; at: number; pulled: number; pushed: number };

export type MemorySyncStatus = {
  /** This machine's name: the hub. */
  machine: string;
  dir: string;
  /** Whether a sync runs here: this Space lists peers. */
  hub: boolean;
  lastRunAt?: number;
  /** The last commit of the hub's history, when git is there. */
  commit?: string;
  peers: PeerSyncState[];
  held: HeldFile[];
  conflicts: MemoryConflict[];
};

const stateDecoder = object({
  version: optional(integer),
  bases: optional(record(record(string))),
  approved: optional(record(array(string))),
  held: optional(array(object({ file: string, from: string, sha256: string, reasons: array(string), at: number }))),
  conflicts: optional(array(object({ file: string, copy: string, machine: string, at: number }))),
  peers: optional(array(object({ name: string, state: string, error: optional(string), at: number, pulled: number, pushed: number }))),
  lastRunAt: optional(number),
});

const peerListDecoder = object({ files: array(object({ name: string, sha256: string, size: optional(number) })) });
const peerFileDecoder = object({ text: string, sha256: string });

export type MemorySyncOptions = {
  /** The hub's workspace memory directory: the merged copy. */
  dir: string;
  /** Where the sync keeps what it knows between rounds (`<workspace>/data/memory-sync.json`). */
  statePath: string;
  /** This machine's name (`SPACE_NAME`). */
  machine: string;
  /** Every peer this Space lists, called every round; none = this Space is no hub, and a round does nothing. */
  peers: () => MemoryPeer[];
  /** Keep a git history of the directory (default: when `git` is on the PATH). */
  git?: boolean;
  now?: () => number;
  log?: (line: string) => void;
};

type State = { bases: Record<string, Record<string, string>>; approved: Record<string, string[]>; held: HeldFile[]; conflicts: MemoryConflict[]; peers: PeerSyncState[]; lastRunAt?: number };

/** The hub's sync of the workspace memory with its peers' (see the top of this file). */
export class MemorySync {
  private state: State | undefined;
  private inFlight: Promise<MemorySyncStatus> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private firstRun: ReturnType<typeof setTimeout> | undefined;
  private commit: string | undefined;
  private readonly git: boolean;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly opts: MemorySyncOptions) {
    this.git = opts.git ?? Boolean(Bun.which("git"));
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((l) => console.log(l));
  }

  /** Sync every `intervalMs`, the first round shortly after the start (the peers' first snapshots are in by then). */
  start(intervalMs = SYNC_INTERVAL_MS, firstDelayMs = 10_000): void {
    this.stop();
    const run = () => void this.sync().catch((e) => this.log(`[memory-sync] ${(e as Error).message}`));
    this.firstRun = setTimeout(run, firstDelayMs);
    this.timer = setInterval(run, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.firstRun) clearTimeout(this.firstRun);
    this.timer = this.firstRun = undefined;
  }

  /** One round with every peer; a round under way is joined, not doubled. */
  sync(): Promise<MemorySyncStatus> {
    if (!this.inFlight) this.inFlight = this.round().finally(() => (this.inFlight = undefined));
    return this.inFlight;
  }

  async status(): Promise<MemorySyncStatus> {
    const s = await this.load();
    return { machine: this.opts.machine, dir: this.opts.dir, hub: this.opts.peers().length > 0, ...(s.lastRunAt !== undefined ? { lastRunAt: s.lastRunAt } : {}), ...(this.commit ? { commit: this.commit } : {}), peers: s.peers, held: s.held, conflicts: s.conflicts };
  }

  /**
   * Let the held versions of `file` travel as they are (the person read them and they hold everywhere): every
   * version held now is approved, by its hash, so a later change is checked again. Returns how many were.
   */
  async approve(file: string): Promise<number> {
    const s = await this.load();
    const shas = s.held.filter((h) => h.file === file).map((h) => h.sha256);
    if (!shas.length) return 0;
    s.approved[file] = [...new Set([...(s.approved[file] ?? []), ...shas])];
    s.held = s.held.filter((h) => h.file !== file);
    await this.save();
    return shas.length;
  }

  private async load(): Promise<State> {
    if (this.state) return this.state;
    const file = Bun.file(this.opts.statePath);
    const empty: State = { bases: {}, approved: {}, held: [], conflicts: [], peers: [] };
    if (!(await file.exists())) return (this.state = empty);
    try {
      const raw = decode(await file.text(), stateDecoder, this.opts.statePath);
      this.state = {
        bases: raw.bases ?? {},
        approved: raw.approved ?? {},
        held: raw.held ?? [],
        conflicts: raw.conflicts ?? [],
        peers: (raw.peers ?? []).map((p) => ({ ...p, state: PEER_STATES.find((x) => x === p.state) ?? "error" })),
        ...(raw.lastRunAt !== undefined ? { lastRunAt: raw.lastRunAt } : {}),
      };
    } catch (e) {
      this.log(`[memory-sync] ${(e as Error).message}; starting from nothing (every differing file is a conflict once)`);
      this.state = empty;
    }
    return this.state;
  }

  private async save(): Promise<void> {
    await writeFileAtomic(this.opts.statePath, JSON.stringify({ version: 1, ...this.state }, null, 2));
  }

  private async round(): Promise<MemorySyncStatus> {
    const all = this.opts.peers();
    if (!all.length) return this.status();
    const s = await this.load();
    const { dir, machine } = this.opts;
    await mkdir(dir, { recursive: true });
    const peers = all.filter((p) => !p.down);
    const machines = [machine, ...all.map((p) => p.name)];
    s.held = [];
    const holdOk = (file: string, from: string, text: string): boolean => {
      const sha = sha256(text);
      if (s.approved[file]?.includes(sha)) return true;
      const reasons = syncCheck(text, machines);
      if (!reasons.length) return true;
      if (!s.held.some((h) => h.file === file && h.from === from && h.sha256 === sha)) s.held.push({ file, from, sha256: sha, reasons, at: this.now() });
      return false;
    };
    const states: PeerSyncState[] = [];
    for (const peer of peers) states.push(await this.syncPeer(peer, s, holdOk));
    // A peer that is not synced this round (down) keeps its last line; one that is no peer any more loses it.
    s.peers = [...states, ...s.peers.filter((p) => all.some((x) => x.name === p.name) && !states.some((x) => x.name === p.name))].sort((a, b) => a.name.localeCompare(b.name));
    // A conflict is done when the person removed (or renamed) its copy.
    const here = await syncFiles(dir);
    s.conflicts = s.conflicts.filter((c) => here.has(c.copy));
    // Approvals of versions no machine holds any more are dropped.
    for (const [file, shas] of Object.entries(s.approved)) {
      const live = shas.filter((sha) => here.get(file)?.sha256 === sha || s.held.some((h) => h.sha256 === sha) || Object.values(s.bases).some((b) => b[file] === sha));
      if (live.length) s.approved[file] = live;
      else delete s.approved[file];
    }
    s.lastRunAt = this.now();
    await refreshIndex(dir, machine);
    await this.save();
    if (this.git) await this.history(states).catch((e) => this.log(`[memory-sync] history: ${(e as Error).message}`));
    return this.status();
  }

  /** One peer: list both sides, then per file the move the three hashes call for. */
  private async syncPeer(peer: MemoryPeer, s: State, holdOk: (file: string, from: string, text: string) => boolean): Promise<PeerSyncState> {
    const at = this.now();
    const out: PeerSyncState = { name: peer.name, state: "ok", at, pulled: 0, pushed: 0 };
    const { dir, machine } = this.opts;
    let remote: Map<string, string>;
    try {
      const r = await peer.request(MEMORY_PEER_PATH, { signal: AbortSignal.timeout(PEER_TIMEOUT_MS) });
      if (r.status === 404) return { ...out, state: "unsupported", error: "the peer's ai-space has no memory routes (an older version)" };
      if (r.status === 403) return { ...out, state: "not-granted", error: (await errorText(r)) || "the peer does not grant the memory scope" };
      if (!r.ok) throw new Error(`list: ${await errorText(r)}`);
      const list = decodeValue(await r.json(), peerListDecoder, `${peer.name} ${MEMORY_PEER_PATH}`);
      remote = new Map(list.files.filter((f) => syncable(f.name)).map((f) => [f.name, f.sha256]));
    } catch (e) {
      return { ...out, state: "error", error: String((e as Error).message ?? e).slice(0, 200) };
    }
    const bases = (s.bases[peer.name] ??= {});
    const local = await syncFiles(dir);
    const names = [...new Set([...remote.keys(), ...local.keys(), ...Object.keys(bases)])].sort();
    const setBase = (name: string, sha: string | undefined) => {
      if (sha) bases[name] = sha;
      else delete bases[name];
    };

    /** The hub's version (or its absence) to the peer, over what the peer has (`theirs`). */
    const push = async (name: string, theirs: string | undefined): Promise<void> => {
      const mine = local.get(name);
      if (mine && !holdOk(name, machine, mine.text)) return;
      const r = mine
        ? await peer.request(`${MEMORY_PEER_PATH}/${encodeURIComponent(name)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: mine.text, base: theirs ?? "" }), signal: AbortSignal.timeout(PEER_TIMEOUT_MS) })
        : await peer.request(`${MEMORY_PEER_PATH}/${encodeURIComponent(name)}?base=${theirs}`, { method: "DELETE", signal: AbortSignal.timeout(PEER_TIMEOUT_MS) });
      // 409: the file changed on the peer since the list; the next round sees the change.
      if (r.status === 409) return void (await r.body?.cancel().catch(() => {}));
      if (!r.ok) throw new Error(`${mine ? "write" : "delete"} ${name}: ${await errorText(r)}`);
      await r.body?.cancel().catch(() => {});
      setBase(name, mine?.sha256);
      out.pushed++;
    };

    /** The peer's text of `name` at `sha`, undefined when it changed since the list. */
    const fetchText = async (name: string, sha: string): Promise<string | undefined> => {
      const r = await peer.request(`${MEMORY_PEER_PATH}/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(PEER_TIMEOUT_MS) });
      if (r.status === 404) return void (await r.body?.cancel().catch(() => {}));
      if (!r.ok) throw new Error(`read ${name}: ${await errorText(r)}`);
      const f = decodeValue(await r.json(), peerFileDecoder, `${peer.name} ${MEMORY_PEER_PATH}/${name}`);
      return f.sha256 === sha && sha256(f.text) === sha ? f.text : undefined;
    };

    /** The peer's version (or its absence) to the hub. */
    const pull = async (name: string, theirs: string | undefined): Promise<void> => {
      const mine = local.get(name)?.sha256 ?? "";
      if (!theirs) {
        if (await putIfUnchanged(dir, name, mine, undefined)) {
          local.delete(name);
          setBase(name, undefined);
          out.pulled++;
        }
        return;
      }
      const text = await fetchText(name, theirs);
      if (text === undefined || !holdOk(name, peer.name, text)) return;
      if (await putIfUnchanged(dir, name, mine, text)) {
        local.set(name, { name, sha256: theirs, size: text.length, text });
        setBase(name, theirs);
        out.pulled++;
      }
    };

    /** Both changed apart: the peer's version beside the hub's under `<name>-<peer>.md`, then the hub's to the peer. */
    const conflict = async (name: string, theirs: string): Promise<void> => {
      // A round before this one kept this very version, but the hub's could not be sent: only that is left to do.
      if (s.conflicts.some((c) => c.file === name && c.machine === peer.name && local.get(c.copy)?.sha256 === theirs)) return push(name, theirs);
      const text = await fetchText(name, theirs);
      if (text === undefined || !holdOk(name, peer.name, text)) return;
      const copy = conflictName(name, peer.name, (n) => local.has(n) || remote.has(n));
      if (!(await putIfUnchanged(dir, copy, "", text))) return;
      local.set(copy, { name: copy, sha256: theirs, size: text.length, text });
      s.conflicts.push({ file: name, copy, machine: peer.name, at: this.now() });
      this.log(`[memory-sync] ${name} changed both here and on ${peer.name}: ${peer.name}'s version kept as ${copy}`);
      out.pulled++;
      await push(name, theirs);
    };

    try {
      for (const name of names) {
        const r = remote.get(name);
        const l = local.get(name)?.sha256;
        const b = bases[name];
        if (r === l) setBase(name, r);
        else if (r === b) await push(name, r);
        else if (l === b) await pull(name, r);
        else if (!r) await push(name, r);
        else if (!l) await pull(name, r);
        else await conflict(name, r);
      }
    } catch (e) {
      return { ...out, state: "error", error: String((e as Error).message ?? e).slice(0, 200) };
    }
    return out;
  }

  /** Commit what changed in the directory (this round's moves and the hub's own agents' edits). */
  private async history(states: PeerSyncState[]): Promise<void> {
    const { dir } = this.opts;
    const git = (...args: string[]) => Bun.$`git -c user.name=ai-space -c user.email=memory-sync@ai-space.invalid -c commit.gpgsign=false ${args}`.cwd(dir).quiet().nothrow();
    if (!(await lstat(join(dir, ".git")).catch(() => null))) {
      const init = await git("init", "-q");
      if (init.exitCode !== 0) throw new Error(`git init: ${init.stderr.toString().trim()}`);
      // The index is generated per machine: not history.
      await Bun.write(join(dir, ".gitignore"), `${MEMORY_INDEX}\n`);
    }
    const st = await git("status", "--porcelain");
    if (!st.stdout.toString().trim()) return;
    const moved = states.filter((p) => p.pulled || p.pushed).map((p) => `${p.name} in ${p.pulled} out ${p.pushed}`);
    await git("add", "-A");
    const c = await git("commit", "-q", "-m", `memory sync${moved.length ? `: ${moved.join(", ")}` : ": edits on this machine"}`);
    if (c.exitCode !== 0) throw new Error(`git commit: ${c.stderr.toString().trim() || c.stdout.toString().trim()}`);
    this.commit = (await git("rev-parse", "--short", "HEAD")).stdout.toString().trim() || undefined;
  }
}

/** `<stem>-<machine>.md`, with `-2`, `-3`… when that is taken too; always a valid memory file name. */
export function conflictName(name: string, machine: string, taken: (n: string) => boolean): string {
  const stem = name.replace(/\.md$/, "");
  const tag = machine.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40);
  for (let i = 1; ; i++) {
    const suffix = `-${tag}${i > 1 ? `-${i}` : ""}.md`;
    const candidate = `${stem.slice(0, 100 - suffix.length)}${suffix}`;
    if (!taken(candidate) && isMemoryName(candidate)) return candidate;
  }
}

async function errorText(r: Response): Promise<string> {
  const text = await r.text().catch(() => "");
  try {
    const j: unknown = JSON.parse(text);
    if (j && typeof j === "object" && "error" in j && typeof j.error === "string") return `HTTP ${r.status}: ${j.error}`;
  } catch {
    /* not JSON */
  }
  return `HTTP ${r.status}${text ? `: ${text.slice(0, 120)}` : ""}`;
}
