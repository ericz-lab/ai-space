import type { ScriptedModel } from "./testing-model.ts";
import type { ModelRequest } from "./types.ts";

/** A Messages server on loopback that answers from a script, for tests that go over HTTP. */
export function serveModel(model: ScriptedModel): { url: string; stop(): void } {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      const body = (await req.json()) as ModelRequest;
      const text = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(out) {
            const send = (ev: object) => out.enqueue(text.encode(`event: ${(ev as { type?: string }).type}\ndata: ${JSON.stringify(ev)}\n\n`));
            try {
              await model.answer({ ...body, signal: req.signal }, send);
            } catch (e) {
              // A script that has run out would be asked again and again: said as a refusal instead.
              if (!req.signal.aborted) send({ type: "error", error: { type: "invalid_request_error", message: String(e) } });
            }
            try {
              out.close();
            } catch {
              /* the client went away */
            }
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) };
}
