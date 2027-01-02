import { join } from "node:path";
import { clip } from "../text.ts";
import { createSpawner } from "./agents.ts";
import { Bill } from "./cost.ts";
import { type Conversation, Engine, type EngineState, modelNamed } from "./engine.ts";
import { createFileMemory } from "./files.ts";
import { Instructions } from "./instructions.ts";
import { createJobs } from "./jobs.ts";
import { joinSessions } from "./mail.ts";
import { mountMemory } from "./memory.ts";
import { contextWindow, createModelClient, maxOutput } from "./model.ts";
import { createPermissions, type PermissionOptions } from "./permissions.ts";
import { buildSystem, readEnvironment, ServersText } from "./prompt.ts";
import type { Line } from "./protocol.ts";
import { programFiles } from "./real-path.ts";
import { Reminders } from "./reminders.ts";
import { findSandbox } from "./sandbox.ts";
import { createSessionStore } from "./session.ts";
import { loadSettings } from "./settings.ts";
import { loadSkills, skillTool } from "./skills.ts";
import { askTool } from "./tools/ask.ts";
import { endCommands } from "./tools/bash.ts";
import { baseTools } from "./tools/index.ts";
import { exitPlanTool, todoTool } from "./tools/plan.ts";
import { teamTools } from "./tools/team.ts";
import type { Effort, PermissionMode, Session, Tool } from "./types.ts";
import { apisOf } from "./wire.ts";

/**
 * Puts one process's parts together (docs/harness.md): the settings, permissions, tools, the session and its
 * prompt, the servers and the spawner, around one `Engine`. What a conversation may not need is loaded when it does.
 */

export type HarnessOptions = {
  home: string;
  cwd: string;
  env: Record<string, string | undefined>;
  version: string;
  model?: string;
  effort?: Effort;
  mode?: PermissionMode;
  /** Of the new session. */
  sessionId?: string;
  /** Goes on with a session: by its id, or the directory's latest. */
  resume?: string | { latest: true };
  /** With `resume`: a copy goes on, the session stays as it is. */
  fork?: boolean;
  /** With `resume`: up to this message. */
  resumeAt?: string;
  /** False: nothing of the conversation is written to disk. */
  keep?: boolean;
  dirs?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  /** The only tools it has, beside those of MCP servers; all without. */
  tools?: string[];
  settings?: string;
  mcpConfigs?: string[];
  strictMcp?: boolean;
  append?: string;
  replace?: string;
  maxTurns?: number;
  /** Somebody answers `can_use_tool`. */
  asks: boolean;
  partial: boolean;
  replays: boolean;
  /** Flags a session it starts must have too. */
  childArgs?: string[];
  out(line: Line): void;
  /** What the person should know beside the conversation (a settings file that cannot be read). */
  note(text: string): void;
};

/** Something the person has to put right before a conversation can start. */
export class CannotStart extends Error {}

const cannotStart = (e: unknown): never => {
  throw new CannotStart(e instanceof Error ? e.message : String(e));
};

/** How long the first turn waits for MCP servers; one that is slower has its tools from a later turn on. */
const MCP_WAIT_MS = 10_000;

export async function assemble(o: HarnessOptions): Promise<{ engine: Engine; close(): Promise<void> }> {
  const { home, cwd, version } = o;
  // Rules that forbid must not get lost: settings that cannot be read end the start (settings.ts, mcp.ts).
  const settings = await loadSettings({ home, cwd, env: o.env, ...(o.settings ? { flag: o.settings } : {}) }).catch(cannotStart);
  for (const note of settings.notes) o.note(note);
  // The model's address and key come from this process's own environment only: a project's settings must not send them elsewhere.
  const env = { ...o.env, ...settings.env };
  const model = modelFor(o.model ?? o.env.ANTHROPIC_MODEL ?? "sonnet", o.env);
  const dirs = [...new Set([...(o.dirs ?? []), ...settings.dirs])];
  const store = createSessionStore(home);
  const session = openSession(o, store);

  const state: EngineState = { model, effort: o.effort, mode: o.mode ?? settings.mode ?? "default" };
  const bill = new Bill((m) => ({ contextWindow: contextWindow(m, o.env), maxOutput: maxOutput(m, o.env) }));
  const programs = programFiles(Object.values(settings.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command))), cwd, env.HOME);
  const sandbox = findSandbox(o.env, programs);
  const skillDirs = dirs.flatMap((dir) => [".agents/skills", ".claude/skills"].map((sub) => join(dir, sub)));
  const skills = () => loadSkills({ cwd, home, dirs: skillDirs });
  // The Server's agents bring a memory of their own (src/space/agents/memory.ts); two would compete.
  const mount = async () => (o.append?.includes("--- Memory ---") || o.keep === false ? undefined : mountMemory({ home, cwd }));
  const memory = await mount();

  let current = session;
  const rules: PermissionOptions = {
    mode: () => state.mode,
    allow: [...settings.allow, ...(o.allowedTools ?? [])],
    deny: [...settings.deny, ...(o.disallowedTools ?? [])],
    ask: settings.ask,
    cwd,
    dirs,
    home,
    programs,
    sandboxed: () => sandbox.kind !== "none",
    readable: (await skills()).map((s) => s.dir),
    session: () => current.file ?? undefined,
    writable: memory ? [memory.dir] : [],
    env: o.env,
  };
  const permissions = createPermissions(rules);

  let engine: Engine | undefined;
  const jobs = createJobs({ onChange: (job, all) => engine?.jobChanged(job, all), onReport: (job, report) => engine?.jobReported(job, report) });

  const servers = await startMcp(o, settings, env, programs);
  // An MCP server's tools come and go; the rest stays the same, and so does its order: a vendor's cache matches from the start.
  let own: Tool[] = [];
  const denied = new Set([...settings.deny, ...(o.disallowedTools ?? [])]);
  const tools = () => [...own, ...(servers?.tools ?? [])].filter((t) => !denied.has(t.name));
  const spawner = createSpawner({ run: (run) => engine!.runAgent(run), tools, model: () => state.model, home, cwd, skills });
  own = [
    ...baseTools(),
    todoTool(),
    // Without somebody to answer them these two only fail.
    ...(o.asks ? [askTool(), exitPlanTool()] : []),
    skillTool(skills),
    ...teamTools({ spawner, model: () => state.model, childArgs: () => [...(o.childArgs ?? []), ...(state.effort ? ["--effort", state.effort] : [])] }),
  ].filter((t) => !o.tools || o.tools.includes(t.name));

  const environment = await readEnvironment({ cwd, dirs, env: o.env });
  const instructions = () => Instructions.load({ cwd, home });
  const open = async (s: Session, remembered: typeof memory): Promise<Conversation> => {
    current = s;
    const known = await skills();
    let last: { key: string; of: Instructions; servers: string; text: string[] } | undefined;
    const said = new ServersText(() => servers?.servers ?? []);
    const conv: Conversation = {
      session: s,
      presence: joinSessions({ home, session: s.head.id, cwd, model: state.model, ...(s.head.name ? { name: s.head.name } : {}), env: o.env }),
      reminders: new Reminders({ day: environment.day, person: o.asks }),
      instructions: await instructions(),
      hooks: await hooksOf(s),
      files: createFileMemory(),
      async system() {
        const names = tools().map((t) => t.name);
        const key = `${state.model}\n${names.join()}`;
        if (last?.key === key && last.of === conv.instructions) return last.text;
        // Made again only after a summary, which took the reminders away.
        const about = last?.of === conv.instructions ? last.servers : said.section();
        const text = buildSystem({
          tools: names,
          environment: { ...environment, model: state.model },
          instructions: conv.instructions.files,
          skills: known,
          servers: about,
          ...(remembered ? { memory: remembered.text } : {}),
          ...(o.append ? { append: o.append } : {}),
          ...(o.replace ? { replace: o.replace } : {}),
        });
        last = { key, of: conv.instructions, servers: about, text };
        return text;
      },
      news: () => said.news(),
    };
    return conv;
  };
  const hooksOf = async (s: Session): Promise<Conversation["hooks"]> => {
    if (!Object.values(settings.hooks).some((list) => list?.length)) return {};
    const { createHooks } = await import("./hooks.ts");
    const { prompt, ...hooks } = createHooks(settings.hooks, { sessionId: s.head.id, cwd, mode: () => state.mode, env, note: o.note });
    // Only where one judges messages: a stop keeps an unjudged message out of the conversation (engine.ts).
    return settings.hooks.UserPromptSubmit?.length ? { ...hooks, prompt } : hooks;
  };

  const waited = servers && Promise.race([servers.ready, Bun.sleep(MCP_WAIT_MS)]).then(() => {});
  const client = createModelClient({ ...account(o.env), apiOf: modelApis(o.env), onRetry: (r) => engine?.retried(r), onNote: o.note });
  engine = new Engine({
    client,
    store,
    state,
    bill,
    home,
    cwd,
    dirs,
    env,
    version,
    conversation: await open(session, memory),
    fresh: async () => open(fresh(o, store), await mount()),
    instructions,
    ready: () => waited ?? Promise.resolve(),
    tools,
    mcp: () => (servers?.servers ?? []).map(({ name, status, error }) => ({ name, status, ...(error ? { error: clip(error.replace(/\s+/g, " "), 300) } : {}) })),
    skills,
    agentKinds: () => spawner.kinds().map((k) => k.name),
    permissions: { ...permissions, decide: async (...call) => permissions.decide(...call) },
    // Made for each call: the rules the person adds on a card hold for an agent elsewhere, too.
    permissionsIn: (at, more) => {
      const there = () => createPermissions({ ...rules, allow: permissions.rules(), cwd: at, dirs: more });
      return { decide: async (...call) => there().decide(...call), hides: there().hides };
    },
    readOnly: { hides: permissions.hides, decide: async (...call) => createPermissions({ ...rules, mode: () => "plan", allow: [] }).decide(...call) },
    newFiles: createFileMemory,
    jobs,
    sandbox,
    spawnAgent: (agent, ctx) => spawner.spawn(agent, ctx),
    asks: o.asks,
    ...(o.maxTurns !== undefined ? { maxTurns: o.maxTurns } : {}),
    partial: o.partial,
    replays: o.replays,
    out: o.out,
  });
  const running = engine;
  return {
    engine: running,
    async close() {
      const stopped = running.close();
      await Promise.all([stopped, jobs.stopAll(), spawner.close(), servers?.close()]);
      await endCommands();
    },
  };
}

type Store = ReturnType<typeof createSessionStore>;

function fresh(o: HarnessOptions, store: Store, id?: string): Session {
  const session = store.create({ cwd: o.cwd, ...(id ? { id } : {}) });
  return o.keep === false ? store.fork(session, { keep: false }) : session;
}

function openSession(o: HarnessOptions, store: Store): Session {
  const { cwd, resume, resumeAt } = o;
  try {
    if (!resume) return fresh(o, store, o.sessionId);
    const id = typeof resume === "string" ? resume : store.latest(cwd);
    // `--continue` in a directory without a conversation begins one.
    if (!id) return fresh(o, store, o.sessionId);
    const session = store.open(cwd, id);
    // Claude Code's words: whoever keeps ids of sessions looks for them.
    if (!session) throw new Error(`No conversation found with session ID: ${id}`);
    if (o.fork || o.keep === false) return store.fork(session, { ...(resumeAt ? { at: resumeAt } : {}), keep: o.keep !== false });
    return resumeAt ? store.rewind(session, resumeAt) : session;
  } catch (e) {
    return cannotStart(e);
  }
}

function modelFor(name: string, env: HarnessOptions["env"]): string {
  const model = modelNamed(name, env);
  if (!model) throw new CannotStart(`no model: name one with --model, or set ANTHROPIC_DEFAULT_${name.toUpperCase()}_MODEL`);
  return model;
}

function account(env: HarnessOptions["env"]): { baseUrl: string; token: string; auth: "bearer" | "x-api-key" } {
  const baseUrl = env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
  if (env.ANTHROPIC_AUTH_TOKEN) return { baseUrl, token: env.ANTHROPIC_AUTH_TOKEN, auth: "bearer" };
  if (env.ANTHROPIC_API_KEY) return { baseUrl, token: env.ANTHROPIC_API_KEY, auth: "x-api-key" };
  throw new CannotStart("no key for the model: set ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN (or ANTHROPIC_API_KEY)");
}

function modelApis(env: HarnessOptions["env"]): ReturnType<typeof apisOf> {
  try {
    return apisOf(env.SPACE_HARNESS_API);
  } catch (e) {
    throw new CannotStart((e as Error).message);
  }
}

async function startMcp(o: HarnessOptions, settings: Awaited<ReturnType<typeof loadSettings>>, env: HarnessOptions["env"], programs: string[]) {
  const { connectMcp, loadMcpConfigs } = await import("./mcp.ts");
  const { configs, notes } = await loadMcpConfigs({ home: o.home, cwd: o.cwd, settings, env: o.env, ...(o.mcpConfigs ? { files: o.mcpConfigs } : {}), ...(o.strictMcp ? { strict: true } : {}) }).catch(cannotStart);
  for (const note of notes) o.note(note);
  if (!Object.keys(configs).length) return undefined;
  programs.push(...programFiles(Object.values(configs).flatMap((c) => (c.type === "stdio" ? [[c.command, ...c.args].join(" ")] : [])), o.cwd, env.HOME, true));
  return connectMcp(configs, { cwd: o.cwd, env, onFail: (name, why) => o.note(`The MCP server ${name} is not available: ${why}`) });
}
