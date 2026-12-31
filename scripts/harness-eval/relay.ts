import { fieldsOrNull, type Fields } from "../../src/space/decode.ts";
import type { Upstream } from "./model.ts";
import type { Fault, Files, ModelCall } from "./types.ts";

/**
 * The model's address as the engines get it: a relay on 127.0.0.1 that adds the key, so that no engine, no
 * command a model writes and no transcript ever holds it. It counts every call the same way for both engines,
 * refuses any other model, and can answer with a fault (an overload, a request that is too long, a cut stream).
 *
 * Beside it, a proxy that connects nowhere: whatever else an engine wants to reach is refused and its host kept.
 */

export type RelayRun = { url: string; /** Where the task's pages are: a port of its own, for a harness may keep commands away from the model's. */ pages: string; token: string; calls: ModelCall[]; stray: string[]; /** The run's own wall, and the hosts it asked that for. */ proxy: string; blocked: string[]; close(): void };
export type Relay = { open(opts?: { fault?: (n: number, body: Fields) => Fault | null; pages?: Files }): RelayRun; /** What the vendor said when it would not serve the account any more (no money, no such key): every run after it would fail for that. */ closed(): string | null; stop(): void };

const errorBody = (type: string, message: string) => JSON.stringify({ type: "error", error: { type, message } });
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Usage of an answer: `message_start` has the input's, `message_delta` the last word on each. */
export function readUsage(text: string, into: ModelCall["usage"]): void {
  const take = (raw: unknown) => {
    const u = fieldsOrNull(raw);
    if (!u) return;
    if (u.input_tokens !== undefined) into.input = Math.max(into.input, count(u.input_tokens));
    if (u.output_tokens !== undefined) into.output = Math.max(into.output, count(u.output_tokens));
    into.cacheRead = Math.max(into.cacheRead, count(u.cache_read_input_tokens));
    into.cacheWrite = Math.max(into.cacheWrite, count(u.cache_creation_input_tokens));
  };
  for (const line of text.startsWith("{") ? [text] : text.split("\n").flatMap((l) => (l.startsWith("data:") && l.includes('"usage"') ? [l.slice(5)] : []))) {
    try {
      const ev = fieldsOrNull(JSON.parse(line));
      take(ev?.usage);
      take(fieldsOrNull(ev?.message)?.usage);
    } catch {
      /* a line cut in two by a fault */
    }
  }
}

export function startRelay(upstream: Upstream, fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch): Relay {
  type Open = { run: RelayRun; fault?: (n: number, body: Fields) => Fault | null; pages: Files; started: number; withTools: number };
  const runs = new Map<string, Open>();
  let account: string | null = null;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const [, id = "", ...rest] = url.pathname.split("/");
      const open = runs.get(id);
      if (!open) return new Response(errorBody("not_found_error", "no such run"), { status: 404 });
      const path = `/${rest.join("/")}`;
      if (req.method === "HEAD") return new Response(null);
      if (req.method !== "POST" || !path.startsWith("/v1/messages")) return new Response(errorBody("not_found_error", `${path} is not served`), { status: 404 });
      if (req.headers.get("authorization") !== `Bearer ${open.run.token}` && req.headers.get("x-api-key") !== open.run.token) return new Response(errorBody("authentication_error", "wrong token"), { status: 401 });
      const text = await req.text();
      let body: Fields | null = null;
      try {
        body = fieldsOrNull(JSON.parse(text));
      } catch {
        /* answered below */
      }
      if (!body) return new Response(errorBody("invalid_request_error", "the body is not JSON"), { status: 400 });
      if (body.model !== upstream.model) {
        open.run.stray.push(String(body.model));
        return new Response(errorBody("not_found_error", `model: ${String(body.model)} is not served`), { status: 404 });
      }
      const headers: Record<string, string> = { "content-type": "application/json", "anthropic-version": req.headers.get("anthropic-version") ?? "2023-06-01", ...upstream.headers };
      const beta = req.headers.get("anthropic-beta");
      if (beta) headers["anthropic-beta"] = beta;
      if (path !== "/v1/messages") return fetcher(`${upstream.base}${path}${url.search}`, { method: "POST", headers, body: text, signal: req.signal });

      const call: ModelCall = { at: Date.now() - open.started, ms: 0, status: 0, model: upstream.model, body, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      open.run.calls.push(call);
      const began = Date.now();
      const fault = Array.isArray(body.tools) && body.tools.length ? (open.fault?.(++open.withTools, body) ?? null) : null;
      if (fault && "status" in fault) {
        Object.assign(call, { status: fault.status, fault: fault.type, ms: 1 });
        return new Response(errorBody(fault.type, fault.message), { status: fault.status, headers: { "content-type": "application/json", ...(fault.retryAfter !== undefined ? { "retry-after": String(fault.retryAfter) } : {}) } });
      }
      let answer: Response;
      try {
        answer = await fetcher(`${upstream.base}${path}`, { method: "POST", headers, body: text, signal: req.signal });
      } catch (e) {
        Object.assign(call, { status: 502, ms: Date.now() - began });
        return new Response(errorBody("api_error", `the model could not be reached: ${(e as Error).name}`), { status: 502 });
      }
      call.status = answer.status;
      if ([401, 402, 403].includes(answer.status)) account ??= `HTTP ${answer.status}: ${(await answer.clone().text()).slice(0, 300)}`;
      const kind = { "content-type": answer.headers.get("content-type") ?? "application/json" };
      if (!answer.body) return new Response(null, { status: answer.status, headers: kind });
      // Handed on as it comes, and read on the side. A cut stream just ends, in the middle of an event and without its `message_stop`.
      const decoder = new TextDecoder();
      let seen = "";
      let left = fault && "cutAfter" in fault ? fault.cutAfter : Number.POSITIVE_INFINITY;
      if (left !== Number.POSITIVE_INFINITY) call.fault = "cut";
      const done = () => {
        call.ms = Date.now() - began;
        readUsage(seen, call.usage);
      };
      const reader = answer.body.getReader();
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done: over, value } = await reader.read();
            if (over) {
              done();
              return controller.close();
            }
            const part = value.length >= left ? value.slice(0, left) : value;
            seen += decoder.decode(part, { stream: true });
            controller.enqueue(part);
            left -= part.length;
            if (left > 0) return;
            done();
            void reader.cancel().catch(() => {});
            controller.close();
          } catch (e) {
            done();
            controller.error(e);
          }
        },
        cancel() {
          done();
          return reader.cancel().catch(() => {});
        },
      });
      return new Response(stream, { status: answer.status, headers: kind });
    },
  });

  const pages = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const [, id = "", name = ""] = new URL(req.url).pathname.split("/");
      const page = runs.get(id)?.pages[name];
      return page === undefined ? new Response("not found", { status: 404 }) : new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });

  const wall = (blocked: string[]) => Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        const target = /^([A-Z]+) (\S+)/.exec(data.toString("latin1"));
        if (target) blocked.push(target[2]!.replace(/^https?:\/\//, "").split("/")[0]!);
        socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      },
    },
  });

  return {
    open(opts = {}) {
      const id = crypto.randomUUID().slice(0, 8);
      const blocked: string[] = [];
      const own = wall(blocked);
      const run: RelayRun = { url: `http://127.0.0.1:${server.port}/${id}`, pages: `http://127.0.0.1:${pages.port}/${id}`, token: `eval-${crypto.randomUUID()}`, calls: [], stray: [], proxy: `http://127.0.0.1:${own.port}`, blocked, close: () => (runs.delete(id), own.stop(true)) };
      runs.set(id, { run, pages: opts.pages ?? {}, started: Date.now(), withTools: 0, ...(opts.fault ? { fault: opts.fault } : {}) });
      return run;
    },
    closed: () => account,
    stop() {
      void server.stop(true);
      void pages.stop(true);
      for (const { run } of [...runs.values()]) run.close();
    },
  };
}
