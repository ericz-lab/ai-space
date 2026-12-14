import { expect, test } from "bun:test";
import { runCli } from "./testing.ts";

test("logs prints the text as is, and follows a stream", async () => {
  const r = await runCli(["logs", "demo", "-n", "5"], (t) => t.scripted.reply(new Response("a\nb\n", { headers: { "content-type": "text/plain" } })));
  expect(r.calls[0]!.url).toBe("http://127.0.0.1:8700/api/apps/demo/logs?lines=5");
  expect(r.out).toEqual(["a", "b"]);
  const sse = 'event: line\ndata: "x"\n\nevent: line\ndata: "y"\n\nevent: end\ndata: {"code":0}\n\n';
  const f = await runCli(["logs", "space", "-f"], (t) => t.scripted.reply(new Response(sse, { headers: { "content-type": "text/event-stream" } })));
  expect(f.calls[0]!.url).toContain("/api/apps/space/logs?lines=100&follow=1");
  expect(f.out).toEqual(["x", "y"]);
  expect(f.code).toBe(0);
});
