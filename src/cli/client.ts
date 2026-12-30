import { networkInterfaces } from "node:os";
import { DEFAULT_PORT, portOf, reachHost } from "../space/port.ts";
import { ApiError, Unreachable } from "./types.ts";

/**
 * The running ai-space, as the CLI sees it: one base URL, the operator token
 * for everything, and the app's own token for the routes that identify the
 * caller by app (notify, events, model, chat) when the command runs inside a
 * task. Errors are typed so `main.ts` can map them to exit codes.
 */

export type Target = { url: string; token: string; appToken: string; app?: string };

export const DEFAULT_URL = `http://127.0.0.1:${DEFAULT_PORT}`;

/**
 * URL: `--url`, `SPACE_API_URL` (a task's command, an app's `space.env`), `SPACE_HOST`/`SPACE_PORT`
 * from the environment or the workspace `.env`, then loopback. Token: `--token`, `SPACE_API_TOKEN`
 * from the environment or the `.env`, then, for a space on this machine (loopback, or an address of its
 * own network interfaces, for one bound to that alone), the token ai-space keeps in
 * `<workspace>/run/operator-token` under `SPACE_AUTH=builtin` (docs/auth.md). `SPACE_APP_TOKEN` and
 * `SPACE_APP` are kept for the routes that take an app's identity. The `.env` is read only for what is not already set.
 * A `--url` that names another machine gets `--token` or a `SPACE_API_TOKEN` set in the environment for
 * that call, never this workspace's own token from its `.env`: that secret belongs to this Space alone.
 */
export async function resolveTarget(
  flags: { url?: string; token?: string },
  env: Record<string, string | undefined>,
  readEnvFile: () => Promise<Record<string, string>>,
  readLocalToken: () => Promise<string> = async () => "",
  addresses: () => string[] = ownAddresses,
): Promise<Target> {
  let file: Record<string, string> | undefined;
  const fromFile = async (key: string) => (file ??= await readEnvFile().catch(() => ({}) as Record<string, string>))[key]?.trim();
  const pick = async (key: string) => env[key]?.trim() || (await fromFile(key));

  let own = env.SPACE_API_URL?.trim();
  if (!own) {
    const host = await pick("SPACE_HOST");
    const port = await pick("SPACE_PORT");
    own = host || port ? `http://${reachHost(host)}:${portOf({ SPACE_PORT: port })}` : DEFAULT_URL;
  }
  const url = flags.url?.trim() || own;
  const foreign = !isLoopback(url) && originOf(url) !== originOf(own);
  const token = flags.token?.trim() || env.SPACE_API_TOKEN?.trim() || (foreign ? "" : await fromFile("SPACE_API_TOKEN")) || (isLoopback(url) || addresses().includes(hostOf(url)) ? await readLocalToken().catch(() => "") : "");
  return { url: url.replace(/\/+$/, ""), token, appToken: env.SPACE_APP_TOKEN?.trim() ?? "", app: env.SPACE_APP?.trim() || undefined };
}

const hostOf = (url: string): string => (URL.canParse(url) ? new URL(url).hostname.replace(/^\[|\]$/g, "") : "");

/** The addresses of this machine's network interfaces. */
const ownAddresses = (): string[] => Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((a) => a.address));

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** Whether two API addresses are one Space: the same origin, or this machine's loopback by another name on the same port. */
export function sameSpace(a: string, b: string): boolean {
  if (originOf(a) === originOf(b)) return true;
  return isLoopback(a) && isLoopback(b) && new URL(a).port === new URL(b).port;
}

/** The next step when nothing answers: the service on this machine, or the address used for another one. */
export function unreachableHint(url: string): string {
  return isLoopback(url)
    ? "is it running? `space service status` shows it, `space service start` starts it"
    : "check the address: --url or SPACE_API_URL names the Space to talk to";
}

export function isLoopback(url: string): boolean {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

export type RequestOptions = {
  /** Present the app's own token when there is one (routes that identify the caller by app). */
  asApp?: boolean;
  /** How long the whole answer may take; `Infinity` for a stream that `signal` ends. */
  timeoutMs?: number;
  /** Lets go of the request, also while its answer is read. */
  signal?: AbortSignal;
  /** Accept these statuses as answers instead of throwing. */
  accept?: number[];
  headers?: Record<string, string>;
  binary?: boolean;
};

/** `id`: the event's own, where it has one. */
export type SseEvent = { event: string; data: string; id?: string };

export class Client {
  constructor(
    readonly target: Target,
    private readonly fetchImpl: typeof fetch,
  ) {}

  get url(): string {
    return this.target.url;
  }

  private headers(opts: RequestOptions, body: boolean): Record<string, string> {
    const token = opts.asApp && this.target.appToken ? this.target.appToken : this.target.token;
    return { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) };
  }

  /** One request; throws `Unreachable` when nothing answers. */
  async raw(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<Response> {
    const url = `${this.target.url}${path.startsWith("/") ? "" : "/"}${path}`;
    const deadline = opts.timeoutMs === Number.POSITIVE_INFINITY ? [] : [AbortSignal.timeout(opts.timeoutMs ?? 30_000)];
    try {
      return await this.fetchImpl(url, {
        method,
        headers: { ...this.headers(opts, body !== undefined), ...opts.headers },
        ...(body !== undefined ? { body: opts.binary ? body as BodyInit : typeof body === "string" ? body : JSON.stringify(body) } : {}),
        signal: AbortSignal.any([...deadline, ...(opts.signal ? [opts.signal] : [])]),
        // The signal is the deadline: Bun ends a connection that is silent for five minutes, before a longer one.
        timeout: false,
      });
    } catch (e) {
      // The cause tells a connection that was refused, where nothing was sent, from one that broke.
      throw Object.assign(new Unreachable(this.target.url, (e as Error).message ?? String(e)), { cause: e });
    }
  }

  /** A JSON request; the parsed body when the answer is ok, `ApiError` otherwise. */
  async json<T = Record<string, unknown>>(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
    const res = await this.raw(method, path, body, opts);
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    const ok = res.ok || opts.accept?.includes(res.status);
    if (!ok) throw new ApiError(res.status, describe(res.status, parsed, this.target.token), parsed);
    return parsed as T;
  }

  get<T = Record<string, unknown>>(path: string, opts?: RequestOptions): Promise<T> {
    return this.json<T>("GET", path, undefined, opts);
  }
  post<T = Record<string, unknown>>(path: string, body?: unknown, opts?: RequestOptions): Promise<T> {
    return this.json<T>("POST", path, body ?? {}, opts);
  }
  patch<T = Record<string, unknown>>(path: string, body: unknown, opts?: RequestOptions): Promise<T> {
    return this.json<T>("PATCH", path, body, opts);
  }
  delete<T = Record<string, unknown>>(path: string, opts?: RequestOptions): Promise<T> {
    return this.json<T>("DELETE", path, undefined, opts);
  }

  /** A text answer (logs). */
  async text(path: string, opts: RequestOptions = {}): Promise<string> {
    const res = await this.raw("GET", path, undefined, opts);
    if (!res.ok) throw await this.refusal(res);
    return res.text();
  }

  /** Why an answer of `raw` that is not ok was none, in the Space's words. */
  async refusal(res: Response): Promise<ApiError> {
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
    return new ApiError(res.status, describe(res.status, parsed), parsed);
  }

  /** Server-sent events, one by one, until the stream ends. A non-2xx answer throws before the first event. */
  async *events(method: string, path: string, body?: unknown, opts: RequestOptions = {}): AsyncGenerator<SseEvent> {
    const res = await this.raw(method, path, body, { timeoutMs: 24 * 3600_000, ...opts });
    if (!res.ok) throw await this.refusal(res);
    if (!res.body) return;
    yield* parseSse(res.body);
  }
}

export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data: string[] = [];
  let id: string | undefined;
  const flush = function* () {
    if (data.length) yield { event, data: data.join("\n"), ...(id !== undefined ? { id } : {}) };
    event = "message";
    data = [];
    id = undefined;
  };
  for await (const chunk of chunks(stream)) {
    buffer += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i).replace(/\r$/, "");
      buffer = buffer.slice(i + 1);
      if (line === "") yield* flush();
      else if (line.startsWith(":")) continue;
      else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  yield* flush();
}

/** A stream as an async iterable, for runtimes whose ReadableStream has no iterator. */
export async function* chunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

function describe(status: number, body: unknown, token = ""): string {
  const b = body as { error?: unknown; raw?: unknown } | null;
  const msg = b && typeof b === "object" ? (typeof b.error === "string" ? b.error : typeof b.raw === "string" ? b.raw.slice(0, 200) : "") : "";
  const text = msg ? `${status}: ${msg}` : `${status}`;
  // An operator route without the operator token: name where the token comes from, except to a turn, whose token ended with it.
  return status === 401 && !token.startsWith("srt_") ? `${text} (pass the operator token with --token or SPACE_API_TOKEN)` : text;
}
