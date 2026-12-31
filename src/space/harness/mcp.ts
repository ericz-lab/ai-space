import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { array, boolean, type Decoder, decode, DecodeError, type Fields, fields, fieldsOrNull, isFields, number, object, optional, record, string } from "../decode.ts";
import { sniffImage } from "../model/images.ts";
import { cutText } from "../text.ts";
import { cutMiddle, keepText, RESULT_CHARS } from "./output.ts";
import { beginGroup, OWN_GROUP, signalGroup } from "./process-group.ts";
import { howToTrust, isFile, projectDirs, type Settings, trusted } from "./settings.ts";
import type { ImageBlock, JsonSchema, TextBlock, Tool, ToolContext, ToolOutcome } from "./types.ts";

/**
 * MCP servers as tools `mcp__<server>__<tool>`: over stdio (a program the harness starts) and streamable HTTP. All
 * connect at once in the background; one that fails or dies is an error in its own calls, never the end of a turn,
 * and the next call starts it again. One that never was there has no tools to call and is tried again by itself.
 */

export type McpConfig =
  | { type: "stdio"; command: string; args: string[]; env: Record<string, string>; /** Milliseconds for one call. */ timeout?: number }
  | { type: "http"; url: string; headers: Record<string, string>; timeout?: number };

export type McpServerView = { name: string; status: "pending" | "connected" | "failed"; error?: string; tools: string[]; /** What the server says about using it. */ instructions?: string };

const PROTOCOL = "2025-06-18";
const START_MS = 30_000;
/** The pauses before a server that never was there is tried again. A program that ends at once would mostly end again (or ask for a login again), so it gets one more try. */
const RETRY_MS = { http: [5_000, 15_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000], stdio: [30_000] };
const CALL_MS = 10 * 60_000;
const MAX_DESCRIPTION = 2000;

// ---------------------------------------------------------------- configuration

const entry = object({ type: optional(string), command: optional(string), args: optional(array(string)), env: optional(record(string)), url: optional(string), headers: optional(record(string)), timeout: optional(number), disabled: optional(boolean) });
const file: Decoder<{ mcpServers?: Fields }> = object({ mcpServers: optional(fields) });

/**
 * The servers for `cwd`: the person's (`mcpServers` in their settings, `--mcp-config` files or JSON) and the
 * project's `.mcp.json`, which names programs to start and so counts only in a trusted directory. `strict`: only
 * those of `files`.
 */
export async function loadMcpConfigs(o: { home: string; cwd: string; settings: Settings; files?: string[]; strict?: boolean; env?: Record<string, string | undefined> }): Promise<{ configs: Record<string, McpConfig>; notes: string[] }> {
  const configs: Record<string, McpConfig> = {};
  const notes: string[] = [];
  const env = { ...process.env, ...o.env, ...o.settings.env };
  const take = (servers: Fields | undefined, source: string) => {
    for (const [name, raw] of Object.entries(servers ?? {})) {
      const config = configOf(raw, `${source}: ${name}`, env);
      if (typeof config === "string") notes.push(config);
      else if (config) configs[name] = config;
      else delete configs[name];
    }
  };
  if (!o.strict) {
    for (const dir of projectDirs(o.cwd, env.HOME || homedir())) {
      const path = join(dir, ".mcp.json");
      if (!(await isFile(path, notes))) continue;
      if (!trusted(o.settings, dir)) {
        notes.push(`The MCP servers of ${path} are not started: this project is not trusted. ${howToTrust(dir, o.home)}`);
        continue;
      }
      try {
        take(decode(await Bun.file(path).text(), file, path).mcpServers, path);
      } catch (e) {
        if (!(e instanceof DecodeError)) throw e;
        notes.push(`${e.message}. Its MCP servers are not started.`);
      }
    }
    take(o.settings.mcpServers, "settings");
  }
  for (const given of o.files ?? []) {
    const inline = given.trim().startsWith("{");
    const path = resolve(o.cwd, given);
    if (!inline && !(await Bun.file(path).exists())) throw new Error(`--mcp-config: there is no file ${path}`);
    take(decode(inline ? given : await Bun.file(path).text(), file, inline ? "--mcp-config" : path).mcpServers, "--mcp-config");
  }
  return { configs, notes };
}

/** `${NAME}` and `${NAME:-default}` in any text of an entry, as in Claude Code. A string answer is what is wrong; null is a server switched off. */
function configOf(raw: unknown, where: string, env: Record<string, string | undefined>): McpConfig | string | null {
  let e: ReturnType<typeof entry>;
  try {
    e = entry(raw, where);
  } catch (error) {
    return `${(error as Error).message}. This MCP server is not started.`;
  }
  if (e.disabled) return null;
  const missing = new Set<string>();
  const filled = (text: string) => text.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_, name: string, other?: string) => env[name] || (other ?? (missing.add(name), "")));
  const all = (map: Record<string, string> | undefined) => Object.fromEntries(Object.entries(map ?? {}).map(([k, v]) => [k, filled(v)]));
  const timeout = e.timeout ? { timeout: e.timeout } : {};
  let config: McpConfig;
  if (e.command && (!e.type || e.type === "stdio")) config = { type: "stdio", command: filled(e.command), args: (e.args ?? []).map(filled), env: all(e.env), ...timeout };
  else if (e.url && (!e.type || e.type === "http" || e.type === "streamable-http")) config = { type: "http", url: filled(e.url), headers: all(e.headers), ...timeout };
  else return `${where}: ${e.type ? `the type ${JSON.stringify(e.type)} is not supported; use "stdio" with a command or "http" with a url` : "it has neither a command nor a url"}. This MCP server is not started.`;
  if (missing.size) return `${where}: ${[...missing].join(", ")} is not set in the environment. This MCP server is not started.`;
  return config;
}

// ---------------------------------------------------------------- the servers

export type McpOptions = { cwd: string; env: Record<string, string | undefined>; /** Milliseconds a server has to start, and one call has where its config says nothing. */ startMs?: number; callMs?: number; /** The pauses between the tries to reach a server that was not there. */ retryMs?: number[]; /** A server could not be reached when the session began. */ onFail?(server: string, why: string): void; /** Tools or a server's state changed. */ onChange?(): void };
export type McpServers = {
  /** All servers have connected or failed. */
  ready: Promise<void>;
  readonly tools: Tool[];
  readonly servers: McpServerView[];
  close(): Promise<void>;
};

export function connectMcp(configs: Record<string, McpConfig>, o: McpOptions): McpServers {
  const servers = Object.entries(configs).map(([name, config]) => new Server(name, config, o));
  const ready = Promise.all(servers.map((s) => s.first())).then(() => {});
  /** The tools of all servers; of those that would have one name, only the tool that is called so itself keeps it. */
  const named = (): NamedTool[] => {
    const all = servers.flatMap((s) => s.tools);
    const same = Map.groupBy(all, (t) => t.name);
    return all.map((t) => {
      const rivals = same.get(t.name)!;
      return rivals.length === 1 || (t.exact && rivals.filter((r) => r.exact).length === 1) ? t : { ...t, name: apart(t) };
    });
  };
  return {
    ready,
    get tools() {
      return named();
    },
    get servers() {
      const all = named();
      return servers.map((s) => ({ ...s.view(), tools: all.flatMap((t) => (t.server === s.name ? [t.name] : [])) }));
    },
    close: async () => void (await Promise.all(servers.map((s) => s.close()))),
  };
}

type Rpc = { line: Line; done(result: Fields): void; fail(error: Error): void };
/** How messages reach a server. `send` settles when the message is on its way; answers come through `take`. */
type Line = { send(message: Fields, signal?: AbortSignal): Promise<void>; close(): Promise<void>; /** The protocol the server agreed to. */ version?: string };
type Ends = { take(message: unknown): void; /** The connection is over, and why. */ ended(why: string): void; /** The server does not know its session any more. */ forgot(why: string): void };

class McpError extends Error {}
/** The server does not know our session, after a restart above all: it did nothing with the message. */
class SessionOver extends McpError {}

/** `exact`: its server and it are called so themselves, no letter was replaced. */
type NamedTool = Tool & { server: string; tool: string; exact: boolean };

class Server {
  tools: NamedTool[] = [];
  private status: McpServerView["status"] = "pending";
  private error: string | undefined;
  private instructions: string | undefined;
  private line: Line | null = null;
  private connecting: Promise<void> | null = null;
  private readonly waiting = new Map<number, Rpc>();
  private nextId = 1;
  private closed = false;
  private again: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly name: string,
    private readonly config: McpConfig,
    private readonly o: McpOptions,
  ) {}

  view(): Omit<McpServerView, "tools"> {
    return { name: this.name, status: this.status, ...(this.error ? { error: this.error } : {}), ...(this.instructions ? { instructions: this.instructions } : {}) };
  }

  /** The first attempt; the later ones go on in the background. */
  async first(): Promise<void> {
    try {
      await this.connect();
    } catch (e) {
      if (this.closed) return;
      this.o.onFail?.(this.name, e instanceof Error ? e.message : String(e));
      this.retry(this.o.retryMs ?? RETRY_MS[this.config.type]);
    }
  }

  private retry([ms, ...later]: number[]): void {
    if (ms === undefined || this.closed) return;
    this.again = setTimeout(() => void this.connect().catch(() => this.retry(later)), ms);
  }

  /** Connected, or the one attempt under way. Rejects with why it failed. */
  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new McpError("the session is ending"));
    if (this.line && this.status === "connected") return Promise.resolve();
    this.connecting ??= this.start().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async start(): Promise<void> {
    this.status = "pending";
    this.error = undefined;
    let mine: Line | null = null;
    // A connection given up may still speak; of what it says only the answers to its calls count.
    const ends: Ends = {
      take: (message) => this.take(message, this.line === mine),
      ended: (why) => (this.line === mine ? void this.lost(why) : undefined),
      // Not `lost`: calls beside this one hear for themselves whether theirs was taken.
      forgot: (why) => {
        if (this.line !== mine) return;
        this.line = null;
        this.status = "failed";
        this.error = why;
      },
    };
    try {
      mine = this.config.type === "stdio" ? stdioLine(this.config, this.o, ends) : httpLine(this.config, ends);
      this.line = mine;
      const ms = this.o.startMs ?? START_MS;
      const hello = await this.request("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "space-harness", version: "1" } }, ms);
      this.instructions = typeof hello.instructions === "string" ? cut(hello.instructions.trim()) || undefined : undefined;
      if (typeof hello.protocolVersion === "string" && /^[\w.-]+$/.test(hello.protocolVersion)) mine.version = hello.protocolVersion;
      await mine.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      if (isFields(fieldsOrNull(hello.capabilities)?.tools)) await this.list(ms);
      this.status = "connected";
      this.o.onChange?.();
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      void this.lost(why);
      throw new McpError(this.error ?? why);
    }
  }

  private async list(ms: number): Promise<void> {
    const found: NamedTool[] = [];
    let cursor: string | undefined;
    // A server that always names a next page would keep us here.
    for (let page = 0; page < 100; page++) {
      const answer = await this.request("tools/list", cursor === undefined ? {} : { cursor }, ms);
      for (const raw of Array.isArray(answer.tools) ? answer.tools : []) {
        const doc = fieldsOrNull(raw);
        if (typeof doc?.name === "string" && !found.some((t) => t.tool === doc.name)) found.push(this.tool(doc.name, doc));
      }
      if (typeof answer.nextCursor !== "string" || !answer.nextCursor || answer.nextCursor === cursor) break;
      cursor = answer.nextCursor;
    }
    this.tools = found;
  }

  private request(method: string, params: Fields, ms: number, signal?: AbortSignal): Promise<Fields> {
    const { line } = this;
    if (!line) return Promise.reject(new McpError(this.error ?? "it is not running"));
    const id = this.nextId++;
    return new Promise<Fields>((done, fail) => {
      const over = new AbortController();
      const finish = () => {
        this.waiting.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
      };
      const giveUp = (why: string) => {
        finish();
        fail(new McpError(why));
        // The server is told, so that it does not work on for nobody.
        if (method !== "initialize") void line.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: why } }).catch(() => {});
        over.abort();
      };
      const stop = () => giveUp("the person stopped it");
      const timer = setTimeout(() => giveUp(`no answer to ${method} within ${Math.round(ms / 100) / 10} seconds`), ms);
      this.waiting.set(id, {
        line,
        done: (result) => {
          finish();
          done(result);
        },
        fail: (error) => {
          finish();
          fail(error);
        },
      });
      if (signal?.aborted) return stop();
      signal?.addEventListener("abort", stop, { once: true });
      line.send({ jsonrpc: "2.0", id, method, params }, over.signal).catch((e) => this.waiting.get(id)?.fail(e instanceof Error ? e : new McpError(String(e))));
    });
  }

  private take(raw: unknown, present: boolean): void {
    if (Array.isArray(raw)) return raw.forEach((one) => this.take(one, present));
    const m = fieldsOrNull(raw);
    if (!m) return;
    if (typeof m.method === "string") {
      if (!present) return;
      if (m.id === undefined) {
        if (m.method === "notifications/tools/list_changed" && this.status === "connected") void this.list(this.o.startMs ?? START_MS).then(() => this.o.onChange?.(), () => {});
        return;
      }
      const answer = m.method === "ping" ? { result: {} } : { error: { code: -32601, message: `${m.method} is not supported by this client` } };
      return void this.line?.send({ jsonrpc: "2.0", id: m.id, ...answer }).catch(() => {});
    }
    const rpc = this.waiting.get(Number(m.id));
    if (!rpc) return;
    const error = fieldsOrNull(m.error);
    if (error) rpc.fail(new McpError(typeof error.message === "string" ? error.message : JSON.stringify(error)));
    else rpc.done(fieldsOrNull(m.result) ?? {});
  }

  /** The connection is gone: what waits on it is answered, and the next call tries anew. Its tools stay known. Settles when it is closed. */
  private lost(why: string): Promise<void> {
    const { line } = this;
    this.line = null;
    this.status = "failed";
    this.error = why;
    // A call in a session before this one may still get its answer there.
    for (const rpc of [...this.waiting.values()]) if (this.closed || rpc.line === line) rpc.fail(new McpError(why));
    if (!this.closed) this.o.onChange?.();
    return line?.close().catch(() => {}) ?? Promise.resolve();
  }

  private tool(name: string, doc: Fields): NamedTool {
    const { schema, also } = schemaOf(doc.inputSchema);
    const hints = fieldsOrNull(doc.annotations);
    const readOnly = hints?.readOnlyHint === true;
    const about = typeof doc.description === "string" && doc.description.trim() ? doc.description.trim() : `The tool ${name} of the MCP server ${this.name}.`;
    return {
      server: this.name,
      tool: name,
      exact: plain(this.name) === this.name && plain(name) === name,
      name: toolName(this.name, name),
      description: `${cut(about)}${Object.keys(also).length ? `\nThe input must also fit this JSON schema: ${cut(JSON.stringify(also))}` : ""}`,
      schema,
      parse: (input) => parseInput(input, schema),
      access: () => ({ kind: "mcp", server: this.name, readOnly }),
      parallel: () => readOnly,
      run: (input, ctx) => this.call(name, input, ctx),
    };
  }

  private async call(tool: string, input: unknown, ctx: ToolContext): Promise<ToolOutcome> {
    const ask = async () => {
      await this.connect();
      return this.request("tools/call", { name: tool, arguments: input }, this.config.timeout ?? this.o.callMs ?? CALL_MS, ctx.signal);
    };
    try {
      // Once more in a session of its own when the server forgot this one.
      return await outcomeOf(await ask().catch((e) => (e instanceof SessionOver ? ask() : Promise.reject(e))), ctx);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      const gone = this.status !== "connected";
      return { isError: true, content: gone ? `The MCP server ${this.name} is not available: ${why}\nCalling it once more starts it again. If that fails too, go on without it and tell the person.` : `${tool} of the MCP server ${this.name} failed: ${why}` };
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.again);
    await this.lost("the session is ending");
  }
}

const cut = (text: string) => (text.length > MAX_DESCRIPTION ? `${cutText(text, MAX_DESCRIPTION)}… (cut)` : text);

/** Names go to the model's API, which takes letters, digits, `_` and `-`, 64 at most. */
export function toolName(server: string, tool: string): string {
  const name = `mcp__${plain(server)}__${plain(tool)}`;
  return name.length <= 64 ? name : marked(name, name);
}
const plain = (name: string) => name.replace(/[^\w-]/g, "_");
/** Cut, with a mark at its end that `of` alone has. */
const marked = (name: string, of: string) => `${name.slice(0, 55)}_${Bun.hash(of).toString(16).padStart(16, "0").slice(0, 8)}`;
/** Its name beside another tool of the same: from what the two are really called, so the same in every session. A rule for the server still holds. */
const apart = (t: NamedTool) => marked(t.name, JSON.stringify([t.server, t.tool]));

/** `also`: what may not stand at the top of a schema, for vendors refuse the whole request for it; the model reads it in the description. */
function schemaOf(raw: unknown): { schema: JsonSchema; also: Fields } {
  const { $schema: _, anyOf, oneOf, allOf, not, enum: values, ...doc } = fieldsOrNull(raw) ?? {};
  const required = Array.isArray(doc.required) ? doc.required.filter((r): r is string => typeof r === "string") : [];
  const also = Object.fromEntries(Object.entries({ anyOf, oneOf, allOf, not, enum: values }).filter(([, v]) => v !== undefined));
  return { schema: { ...doc, type: "object", properties: fieldsOrNull(doc.properties) ?? {}, required } as JsonSchema, also };
}

/** The server checks its input itself; here only what models get wrong on the way: a value, or all of it, as JSON text. */
function parseInput(raw: unknown, schema: JsonSchema): ReturnType<Tool["parse"]> {
  let input = raw ?? {};
  if (typeof input === "string") input = json(input) ?? input;
  if (!isFields(input)) return { ok: false, error: "the input must be a JSON object with the tool's parameters" };
  const out: Fields = {};
  for (const [key, value] of Object.entries(input)) {
    const types = typeof value === "string" ? typesOf(schema.properties[key], schema) : ["string"];
    const parsed = types.includes("string") ? undefined : json(String(value));
    const type = parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed;
    out[key] = types.includes(type) || (type === "number" && types.includes("integer")) ? parsed : value;
  }
  const missing = (schema.required ?? []).filter((key) => out[key] === undefined);
  return missing.length ? { ok: false, error: `${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} missing` } : { ok: true, input: out };
}

/** The types a parameter takes, through its alternatives and a `$ref` of the same schema; with "string" among them when that is not plain. */
function typesOf(raw: unknown, root: JsonSchema, depth = 0): string[] {
  const doc = fieldsOrNull(raw);
  if (!doc || depth > 3) return ["string"];
  if (typeof doc.type === "string") return [doc.type];
  if (Array.isArray(doc.type)) return doc.type.map(String);
  const [, defs, name] = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(String(doc.$ref)) ?? [];
  if (defs && name) return typesOf(fieldsOrNull(fieldsOrNull(root)?.[defs])?.[name], root, depth + 1);
  const either = [doc.anyOf, doc.oneOf, doc.allOf].find(Array.isArray);
  return either?.length ? either.flatMap((one: unknown) => typesOf(one, root, depth + 1)) : ["string"];
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The API refuses a larger one, as tools/read.ts knows. */
const MAX_IMAGE_BYTES = 3_750_000;

/** A picture by its bytes: servers name a wrong type, or send a whole data URL, and the vendor then refuses the request. Undefined for what is none. */
function pictureOf(data: string): ImageBlock | TextBlock | undefined {
  const bytes = Buffer.from(data.replace(/^data:[^,]{0,100},/, ""), "base64");
  const type = sniffImage(bytes);
  if (!type) return undefined;
  if (bytes.length > MAX_IMAGE_BYTES) return { type: "text", text: `[image: ${(bytes.length / 1e6).toFixed(1)} MB, and at most ${MAX_IMAGE_BYTES / 1e6} MB can be shown; ask for a smaller one]` };
  return { type: "image", source: { type: "base64", media_type: type, data: bytes.toString("base64") } };
}

async function outcomeOf(result: Fields, ctx: ToolContext): Promise<ToolOutcome> {
  const blocks = (Array.isArray(result.content) ? result.content : []).flatMap((raw): (TextBlock | ImageBlock)[] => {
    const b = fieldsOrNull(raw);
    if (!b) return [];
    const type = String(b.mimeType ?? "");
    if (b.type === "text" && typeof b.text === "string") return [{ type: "text", text: b.text }];
    const picture = b.type === "image" && typeof b.data === "string" ? pictureOf(b.data) : undefined;
    if (picture) return [picture];
    if (b.type === "resource_link") return [{ type: "text", text: `[${String(b.name ?? "resource")}: ${String(b.uri ?? "")}]` }];
    const inner = b.type === "resource" ? fieldsOrNull(b.resource) : null;
    if (typeof inner?.text === "string") return [{ type: "text", text: inner.text }];
    return [{ type: "text", text: `[${String(inner?.uri ?? b.type)}: ${type || String(inner?.mimeType ?? "data")} that cannot be shown here]` }];
  });
  if (!blocks.length && result.structuredContent !== undefined) blocks.push({ type: "text", text: JSON.stringify(result.structuredContent) });
  const text = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  const short = text.length > RESULT_CHARS ? cutMiddle(text, RESULT_CHARS, await keepText(ctx, text)) : text;
  const images = blocks.filter((b) => b.type === "image");
  const content = images.length ? [...(short ? [{ type: "text" as const, text: short }] : []), ...images] : short || "(the tool answered with nothing)";
  return { content, ...(result.isError === true ? { isError: true } : {}) };
}

// ---------------------------------------------------------------- stdio

function stdioLine(config: McpConfig & { type: "stdio" }, o: McpOptions, ends: Ends): Line {
  const env: Record<string, string> = {};
  // The model's key is the harness's own.
  for (const [name, value] of Object.entries(o.env)) if (value !== undefined && !/^ANTHROPIC_(AUTH_TOKEN|API_KEY)$/.test(name)) env[name] = value;
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    proc = Bun.spawn([config.command, ...config.args], { cwd: o.cwd, env: { ...env, ...config.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe", ...OWN_GROUP });
    beginGroup(proc.pid);
  } catch (e) {
    throw new McpError(`${config.command} could not be started: ${e instanceof Error ? e.message : String(e)}`);
  }
  let words = "";
  const heard = lines(proc.stderr, (line) => {
    words = `${words}${line}\n`.slice(-2000);
  });
  // Some print a banner to stdout before they speak JSON.
  void lines(proc.stdout, (line) => {
    const message = json(line);
    if (message !== undefined) ends.take(message);
  });
  const kill = (signal: "SIGTERM" | "SIGKILL" | 0) => signalGroup(proc.pid, signal);
  /** What the program started and left behind (a browser, or itself behind `npx`): asked to end, a second later made to. */
  const endRest = async () => {
    if (!kill("SIGTERM")) return;
    for (let i = 0; i < 20; i++) {
      await Bun.sleep(50);
      if (!kill(0)) return;
    }
    kill("SIGKILL");
  };
  const allEnded = proc.exited.then(async (code) => {
    const rest = endRest();
    await Promise.race([heard, Bun.sleep(200)]);
    ends.ended(`its program ended with ${proc.signalCode ?? `exit code ${code}`}${words.trim() ? `. Its last words:\n${words.trim()}` : ""}`);
    await rest;
  });
  return {
    async send(message) {
      if (proc.exitCode !== null || proc.killed) return;
      proc.stdin.write(`${JSON.stringify(message)}\n`);
      await proc.stdin.flush();
    },
    // As the protocol says: its input ends, then it is asked, then it is made to.
    async close() {
      const gone = (ms: number) => Promise.race([proc.exited.then(() => true), Bun.sleep(ms).then(() => false)]);
      await Promise.resolve(proc.stdin.end()).catch(() => {});
      if (await gone(500)) return allEnded;
      kill("SIGTERM");
      if (await gone(1000)) return allEnded;
      kill("SIGKILL");
      await allEnded;
    },
  };
}

async function lines(stream: ReadableStream<Uint8Array>, take: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let rest = "";
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    const parts = (rest + decoder.decode(r.value, { stream: true })).split("\n");
    rest = parts.pop()!;
    for (const line of parts) take(line.replace(/\r$/, ""));
  }
  if (rest) take(rest);
}

// ---------------------------------------------------------------- streamable HTTP

function httpLine(config: McpConfig & { type: "http" }, ends: Ends): Line {
  let session: string | null = null;
  const all = new AbortController();
  /** Of the server's own stream. */
  const own = new AbortController();
  const headers = (accept: string) => ({ ...config.headers, Accept: accept, ...(session ? { "Mcp-Session-Id": session } : {}), ...(line.version ? { "MCP-Protocol-Version": line.version } : {}) });

  /** What the server says by itself, `list_changed` above all; one that has no such stream answers 405. */
  const listen = async () => {
    const res = await fetch(config.url, { headers: headers("text/event-stream"), signal: own.signal });
    if (res.ok && res.body && /event-stream/.test(res.headers.get("content-type") ?? "")) await events(res.body, ends.take);
    else await res.body?.cancel();
  };

  const line: Line = {
    async send(message, signal) {
      let res: Response;
      const known = session !== null;
      try {
        res = await fetch(config.url, { method: "POST", headers: { ...headers("application/json, text/event-stream"), "Content-Type": "application/json" }, body: JSON.stringify(message), signal: signal ? AbortSignal.any([signal, all.signal]) : all.signal });
      } catch (e) {
        if (signal?.aborted || all.signal.aborted) return;
        const why = `${new URL(config.url).origin} cannot be reached (${e instanceof Error ? e.message : String(e)})`;
        ends.ended(why);
        throw new McpError(why);
      }
      session = res.headers.get("mcp-session-id") ?? session;
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).trim().slice(0, 500);
        const why = res.status === 401 || res.status === 403 ? `it refused the access (HTTP ${res.status}); its entry needs the right "headers"` : `it answered HTTP ${res.status}${text ? `: ${text}` : ""}`;
        // Some answer 400 where the protocol says 404.
        if (known && (res.status === 404 || (res.status === 400 && /session/i.test(text)))) {
          session = null;
          own.abort();
          // Said here, for a notice finds it out as well, and nobody waits for that one.
          ends.forgot(why);
          throw new SessionOver(why);
        }
        throw new McpError(why);
      }
      if (message.method === "notifications/initialized") void listen().catch(() => {});
      if (message.id === undefined || message.method === undefined) return void (await res.body?.cancel());
      try {
        if (/event-stream/.test(res.headers.get("content-type") ?? "")) {
          if (res.body) await events(res.body, ends.take);
        } else ends.take(json(await res.text()));
      } catch (e) {
        if (!signal?.aborted) throw new McpError(`the connection broke (${e instanceof Error ? e.message : String(e)})`);
      }
      // Nothing waits any more when the answer was in it.
      throw new McpError("it ended its answer without a result");
    },
    async close() {
      const ending = session ? fetch(config.url, { method: "DELETE", headers: headers("application/json"), signal: AbortSignal.timeout(1000) }).then((r) => r.body?.cancel()) : undefined;
      session = null;
      own.abort();
      all.abort();
      await ending?.catch(() => {});
    },
  };
  return line;
}

/** The messages of a stream of server-sent events. */
async function events(body: ReadableStream<Uint8Array>, take: (message: unknown) => void): Promise<void> {
  let data: string[] = [];
  const flush = () => {
    if (data.length) take(json(data.join("\n")));
    data = [];
  };
  await lines(body, (line) => {
    if (line === "") flush();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  });
  flush();
}
