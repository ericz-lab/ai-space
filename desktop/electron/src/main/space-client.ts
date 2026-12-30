/**
 * The main process's own calls to one Space: through that Space's session, so the cookies the person got by signing in on the
 * panel ride along and no token is used. A redirect is never followed: with a 401 or 403 it means
 * "sign in" (core's `checkResponse`). A write names the Space's origin, as the panel's page does.
 * No Electron here: `fetch` is the session's (src/main/spaces.ts), a test's otherwise.
 */
import { checkResponse, SpaceError } from "../core/check.ts";
import { origin, resolveUrl } from "../core/url.ts";
import type { ProxyFetch } from "./proxy.ts";

export type Answer = { status: number; body: string; contentType: string };

export class SpaceClient {
  readonly base: string;

  constructor(
    space: string,
    private readonly fetchImpl: ProxyFetch,
    private readonly timeoutMs = 15_000,
  ) {
    this.base = origin(space) ?? space.replace(/\/+$/, "");
  }

  url(path: string): string {
    return resolveUrl(path, `${this.base}/`) ?? this.base + path;
  }

  /** The bare answer, whatever its status; throws a `network` SpaceError only when nothing answered. */
  async answer(method: string, path: string, json?: unknown): Promise<Answer> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      headers.Origin = this.base;
    }
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path), {
        method,
        headers,
        redirect: "manual",
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new SpaceError("network", e instanceof Error ? e.message : String(e));
    }
    // An answer that stops half way is none. Of a write, its status still says that it arrived.
    const body =
      res.status >= 300 && res.status < 400
        ? ""
        : await res.text().catch((e) => {
            if (method !== "GET") return "";
            throw new SpaceError("network", e instanceof Error ? e.message : String(e));
          });
    return { status: res.status, body, contentType: res.headers.get("content-type") ?? "" };
  }

  async get(path: string): Promise<unknown> {
    const a = await this.answer("GET", path);
    checkResponse(a.status, a.body);
    try {
      return JSON.parse(a.body) as unknown;
    } catch {
      throw new SpaceError("invalid", `${path}: not JSON`);
    }
  }

  async send(method: string, path: string, body: unknown): Promise<unknown> {
    const a = await this.answer(method, path, body);
    checkResponse(a.status, a.body);
    try {
      return JSON.parse(a.body) as unknown;
    } catch {
      return {};
    }
  }
}
