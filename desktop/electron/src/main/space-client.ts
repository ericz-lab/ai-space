/**
 * HTTP to a Space, from the main process only. Every answer becomes a `Result`: the data, or a
 * `Problem` in the words the screens use (shared/types.ts). No Electron here; `fetch` is injected.
 *
 * Credentials: the connection's bearer when it has one. A write without a bearer carries
 * `Origin: <base URL>`, which the Space requires of a tokenless write (docs/auth.md).
 */
import type { Problem, Result } from "../shared/types.ts";
import type { Connection } from "./connection.ts";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const REQUEST_TIMEOUT_MS = 15_000;

/** The Space's message for a refusal, from its `{ ok: false, error }` body. */
const messageOf = (body: unknown): string | undefined => {
  if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") return (body as { error: string }).error;
  return undefined;
};

/**
 * An HTTP answer that is not a success, as a Problem. `orders` marks the call that tells whether
 * the Space has Orders at all, where a 404 means "this Space does not support this yet".
 */
export function problemFromStatus(status: number, body: unknown, opts: { orders?: boolean } = {}): Problem {
  const message = messageOf(body);
  if (status === 401 || /sign-in required/i.test(message ?? "")) return { kind: "signin", status, ...(message ? { message } : {}) };
  if (status === 403) return { kind: "signin", status, ...(message ? { message } : {}) };
  if (status === 404) return { kind: opts.orders ? "unsupported" : "gone", status, ...(message ? { message } : {}) };
  return { kind: "error", status, message: message ?? `HTTP ${status}` };
}

/** A failed connection: on this machine nothing listens (not found), elsewhere the network failed. */
export function problemFromError(e: unknown, local: boolean): Problem {
  const err = e as { name?: string; message?: string; cause?: { code?: string } };
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return { kind: local ? "not-found" : "offline", message: "timed out" };
  return { kind: local ? "not-found" : "offline", message: err?.cause?.code ?? err?.message ?? String(e) };
}

export type RequestOpts = { orders?: boolean; timeoutMs?: number; signal?: AbortSignal };

export class SpaceClient {
  constructor(
    readonly connection: Connection,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  get baseUrl(): string {
    return this.connection.baseUrl;
  }

  private async headers(method: string, json: boolean): Promise<Record<string, string>> {
    const h: Record<string, string> = { accept: "application/json" };
    const bearer = await this.connection.bearer();
    if (bearer) h.authorization = `Bearer ${bearer}`;
    else if (method !== "GET" && method !== "HEAD") h.origin = new URL(this.baseUrl).origin;
    if (json) h["content-type"] = "application/json";
    return h;
  }

  private url(path: string): string {
    if (!path.startsWith("/api/")) throw new Error(`not an API path: ${path}`);
    return `${this.baseUrl}${path}`;
  }

  /** A JSON call. A 2xx with a body that is not JSON (or `ok: false`) is not a Space answer. */
  async json<T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown, opts: RequestOpts = {}): Promise<Result<T>> {
    const url = this.url(path);
    let r: Response;
    try {
      r = await this.fetchImpl(url, {
        method,
        headers: await this.headers(method, body !== undefined),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (e) {
      return { ok: false, problem: problemFromError(e, this.connection.local) };
    }
    const text = await r.text().catch(() => "");
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      return { ok: false, problem: r.ok ? { kind: "not-a-space", status: r.status } : problemFromStatus(r.status, undefined, opts) };
    }
    if (!r.ok) return { ok: false, problem: problemFromStatus(r.status, parsed, opts) };
    if (parsed && typeof parsed === "object" && (parsed as { ok?: unknown }).ok === false) return { ok: false, problem: { kind: "error", status: r.status, message: messageOf(parsed) ?? "refused" } };
    return { ok: true, data: parsed as T };
  }

  /** `GET /api/space`: is it ai-space at all. Public on every Space. */
  async identify(): Promise<Result<{ product: string; version?: string }>> {
    const r = await this.json<{ product?: unknown; version?: unknown }>("GET", "/api/space", undefined, { timeoutMs: 5_000 });
    if (!r.ok) return r;
    if (r.data.product !== "ai-space") return { ok: false, problem: { kind: "not-a-space" } };
    return { ok: true, data: { product: "ai-space", ...(typeof r.data.version === "string" ? { version: r.data.version } : {}) } };
  }

  /** Bytes (a screenshot), at most `max`, with their type. */
  async bytes(path: string, max: number): Promise<Result<{ mime: string; data: Uint8Array }>> {
    const url = this.url(path);
    let r: Response;
    try {
      r = await this.fetchImpl(url, { headers: await this.headers("GET", false), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: "error" });
    } catch (e) {
      return { ok: false, problem: problemFromError(e, this.connection.local) };
    }
    if (!r.ok) return { ok: false, problem: problemFromStatus(r.status, await r.json().catch(() => undefined)) };
    const length = Number(r.headers.get("content-length") ?? 0);
    if (length > max) return { ok: false, problem: { kind: "error", message: "too large" } };
    const data = new Uint8Array(await r.arrayBuffer());
    if (data.byteLength > max) return { ok: false, problem: { kind: "error", message: "too large" } };
    return { ok: true, data: { mime: (r.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase(), data } };
  }

  /** A multipart form (the clip fallback's `POST /api/voice/transcribe`), its JSON answer. */
  async form<T>(path: string, form: FormData, opts: RequestOpts = {}): Promise<Result<T>> {
    const url = this.url(path);
    let r: Response;
    try {
      const headers = await this.headers("POST", false);
      r = await this.fetchImpl(url, { method: "POST", headers, body: form, signal: opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS), redirect: "error" });
    } catch (e) {
      return { ok: false, problem: problemFromError(e, this.connection.local) };
    }
    const parsed = await r.json().catch(() => undefined);
    if (!r.ok) return { ok: false, problem: problemFromStatus(r.status, parsed, opts) };
    if (!parsed || typeof parsed !== "object") return { ok: false, problem: { kind: "not-a-space", status: r.status } };
    if ((parsed as { ok?: unknown }).ok === false) return { ok: false, problem: { kind: "error", status: r.status, message: messageOf(parsed) ?? "refused" } };
    return { ok: true, data: parsed as T };
  }

  /**
   * Where a WebSocket to the Space goes and what it carries: ws(s):// of the base URL, the bearer
   * when there is one, and `Origin` set to the Space's own (its same-origin rule for sockets).
   */
  async socketTarget(path: string): Promise<{ url: string; headers: Record<string, string> }> {
    const http = this.url(path);
    const headers: Record<string, string> = { origin: new URL(this.baseUrl).origin };
    const bearer = await this.connection.bearer();
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    return { url: http.replace(/^http/, "ws"), headers };
  }

  /** An event stream (SSE); the caller reads the body. Throws on a failed connection or a refusal. */
  async stream(path: string, signal: AbortSignal): Promise<Response> {
    const h = await this.headers("GET", false);
    h.accept = "text/event-stream";
    const r = await this.fetchImpl(this.url(path), { headers: h, signal, redirect: "error" });
    if (!r.ok || !r.body) {
      const problem = problemFromStatus(r.status, await r.json().catch(() => undefined));
      throw Object.assign(new Error(problem.message ?? `HTTP ${r.status}`), { problem });
    }
    return r;
  }
}
