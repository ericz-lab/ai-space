import { type Fields, isFields } from "../decode.ts";
import { redact } from "../feedback/context.ts";
import { readLines, tail } from "./live.ts";
import { endProcess, folderThere, quiet } from "./process.ts";

/**
 * The client side of the Agent Client Protocol's transport (agentclientprotocol.com, protocol
 * version 1), which every adapter that speaks it shares: one agent process, newline-delimited
 * JSON-RPC 2.0 over its stdio, calls matched to their answers, the agent's own requests and
 * notifications handed on, and its end told once. What the messages mean is the adapter's.
 *
 * What an agent writes is not trusted to be well formed: a line that is not JSON, or no JSON-RPC
 * object, is passed over (the last one is kept, as it often says why nothing works), and an answer
 * to a call nobody made is ignored.
 */

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_CLIENT = { name: "ai-space", version: "1.0" } as const;

export type RpcId = number | string;

/** An agent's own error answer; `code` as JSON-RPC and ACP number them. */
export class AcpError extends Error {
  override name = "AcpError";
  constructor(message: string, readonly code: number | undefined) {
    super(message);
  }
}

export const ACP_AUTH_REQUIRED = -32000;
const METHOD_NOT_FOUND = -32601;
/** Refusing one of these, the agent does not start; its log then often says why, in words the answer lacks. */
const OPENING = new Set(["initialize", "session/new", "session/load", "session/resume"]);
/** The log comes on another pipe than the answer, and may be a moment behind it. */
const LOG_WAIT_MS = 100;

/** What an agent said for its log or its developers, as an error may show it; at most this much of it. */
const shown = (text: string): string => redact(Bun.stripANSI(text).trim());
const MAX_SHOWN = 500;
/** An error's own explanation beside its message ("Internal error"): `data` as text, or its `details`. */
const detailsOf = (data: unknown): string => {
  const details = isFields(data) ? data.details : data;
  return typeof details === "string" ? shown(details).slice(0, MAX_SHOWN) : "";
};

export type AcpPeerOptions = {
  cmd: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  /** What the errors call the agent (`Antigravity CLI`). */
  label: string;
  /** The error of an error answer without words. */
  unexplained: string;
  /** Ask the agent's children to end with it: for a command that may be a wrapper. */
  tree?: boolean;
  onNotify: (method: string, params: Fields) => void;
  /** A request of the agent's; false when nobody handles it, which is then answered so. */
  onRequest: (id: RpcId, method: string, params: Fields | undefined) => boolean;
  /** The process ended: its own last words, or that it did. Every open call has been refused by then. */
  onExit: (why: string) => void;
};

export class AcpPeer {
  alive = true;
  /** The last line on stdout that was no message. */
  stray = "";
  private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private readonly calls = new Map<number, { method: string; resolve: (r: Fields) => void; reject: (e: Error) => void }>();
  private readonly stderr: { text: () => string };
  private serial = 0;
  /** Why stdout could not be read further (an event line over the limit); the end is told with it. */
  private readError: string | undefined;

  constructor(private readonly opts: AcpPeerOptions) {
    this.proc = Bun.spawn(opts.cmd, { cwd: folderThere(opts.cwd), env: opts.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const proc = this.proc;
    this.stderr = tail(proc.stderr);
    void readLines(proc.stdout, (line) => this.line(line))
      .catch((e: unknown) => {
        this.readError = (e as Error).message;
        this.kill();
      })
      .then(() => proc.exited)
      .then((code) => this.exited(code));
  }

  get whenExited(): Promise<number> {
    return this.proc.exited;
  }

  call(method: string, params: unknown): Promise<Fields> {
    if (!this.alive) return Promise.reject(new Error(`${this.opts.label} is not running`));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { method, resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  answer(id: RpcId, result: unknown): void {
    this.write({ jsonrpc: "2.0", id, result });
  }

  refuse(id: RpcId, code: number, message: string): void {
    this.write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  /** End it: a last request nobody waits for (`session/close`), the end of its input, and a moment to go by itself. */
  close(last?: { method: string; params: unknown }): void {
    if (!this.alive) return;
    if (last) this.write({ jsonrpc: "2.0", id: ++this.serial, ...last });
    this.alive = false;
    try {
      quiet(this.proc.stdin.end());
    } catch {
      /* already closed */
    }
    setTimeout(() => this.kill(), 500).unref?.();
  }

  kill(): void {
    this.alive = false;
    endProcess(this.proc, { tree: this.opts.tree });
  }

  private line(line: string): void {
    let m: unknown;
    try {
      m = JSON.parse(line);
    } catch {
      this.stray = line.slice(0, 300);
      return;
    }
    if (!isFields(m)) return;
    const id = typeof m.id === "number" || typeof m.id === "string" ? m.id : undefined;
    const method = typeof m.method === "string" ? m.method : "";
    const params = isFields(m.params) ? m.params : undefined;
    if (method && id !== undefined) {
      if (!this.opts.onRequest(id, method, params)) this.refuse(id, METHOD_NOT_FOUND, `ai-space does not handle ${method}`);
      return;
    }
    if (id !== undefined) {
      const call = this.calls.get(Number(id));
      if (!call) return;
      this.calls.delete(Number(id));
      if (m.error) {
        const error = isFields(m.error) ? m.error : {};
        const message = typeof error.message === "string" ? error.message : this.opts.unexplained;
        const code = typeof error.code === "number" ? error.code : undefined;
        const refuse = (more: string) => call.reject(new AcpError(more && !message.includes(more) ? `${message}: ${more}` : message, code));
        const details = detailsOf(error.data);
        // A missing sign-in explains itself.
        if (details || code === ACP_AUTH_REQUIRED || !OPENING.has(call.method)) return refuse(details);
        setTimeout(() => refuse(shown(this.stderr.text()).slice(-MAX_SHOWN)), LOG_WAIT_MS);
      } else call.resolve(isFields(m.result) ? m.result : {});
      return;
    }
    if (method && params) this.opts.onNotify(method, params);
  }

  private exited(code: number): void {
    this.alive = false;
    for (const call of this.calls.values()) call.reject(new Error(`${this.opts.label} exited`));
    this.calls.clear();
    this.opts.onExit((this.readError ?? (this.stderr.text().trim() || `${this.opts.label} exited with ${code}`)).slice(-800));
  }

  private write(message: unknown): void {
    if (!this.alive) return;
    try {
      // An asynchronous failure (EPIPE) kills too, so exited() still tells the end with the error.
      for (const r of [this.proc.stdin.write(JSON.stringify(message) + "\n"), this.proc.stdin.flush()]) if (r instanceof Promise) r.catch(() => this.kill());
    } catch {
      this.kill();
    }
  }
}

/** The text of a content block, or of a tool result's list of them. */
export function acpText(content: unknown): string {
  if (typeof content === "string") return content;
  if (isFields(content)) return content.type === "text" && typeof content.text === "string" ? content.text : "";
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((item) => (!isFields(item) ? [] : item.type === "content" ? [acpText(item.content)] : typeof item.text === "string" ? [item.text] : []))
    .filter(Boolean)
    .join("\n");
}

export type AcpOption = { optionId: string; kind: string; name: string };

/** The answers a `session/request_permission` offers; what is not one is left out. */
export function acpOptions(raw: unknown): AcpOption[] {
  return (Array.isArray(raw) ? raw : []).flatMap((o) => (isFields(o) && typeof o.optionId === "string" && typeof o.kind === "string" ? [{ optionId: o.optionId, kind: o.kind, name: typeof o.name === "string" ? o.name : "" }] : []));
}

/** `session/request_permission`'s result: the option picked, or that the turn was cancelled. */
export const acpOutcome = (option: AcpOption | undefined) => ({ outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } });
