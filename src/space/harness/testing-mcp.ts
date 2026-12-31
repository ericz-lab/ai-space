/**
 * A small MCP server for the tests of mcp.ts: `bun testing-mcp.ts [mode]` over stdio, `fakeMcp()` for HTTP.
 * Modes: `die` ends at once with words on stderr, `mute` never answers, `helpers` has a tool that leaves a program
 * running which does not end when asked, `later <file>` has its tools only once that file is there.
 */
type Message = { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown>; cursor?: string } };
type Say = (message: object) => void;

/** One pixel. */
export const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const text = (text: string, more: object = {}) => ({ content: [{ type: "text", text }], ...more });
export const tool = (name: string, properties: object = {}, more: object = {}) => ({ name, description: `Does ${name}`, inputSchema: { type: "object", properties }, ...more });

/** `tools` and `call` take the place of its own; `version` is the protocol it agrees to. */
export type FakeOptions = { tools?: object[] | (() => object[]); call?: (name: string, input: Record<string, unknown>) => object; version?: string };

export function fakeMcp(o: FakeOptions = {}) {
  let extra = false;
  const cancelled: unknown[] = [];
  /** Answers one message through `say`; `slow` never answers. */
  const take = (m: Message, say: Say) => {
    const reply = (result: object) => say({ jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") return reply({ protocolVersion: o.version ?? "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fake", version: "1" }, instructions: "Say please." });
    if (m.method === "notifications/cancelled") return void cancelled.push(m.params);
    if (m.method === "tools/list") {
      if (o.tools) return reply({ tools: typeof o.tools === "function" ? o.tools() : o.tools });
      if (!m.params?.cursor) return reply({ tools: [tool("echo", { n: { type: "number" }, list: { type: "array" }, text: { type: "string" } }, { annotations: { readOnlyHint: true } }), tool("grow")], nextCursor: "2" });
      return reply({ tools: [tool("fail"), tool("slow"), tool("die"), tool("big"), tool("picture"), tool("env"), tool("need", { a: { type: "string" } }, { inputSchema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } }), ...(extra ? [tool("late")] : [])] });
    }
    if (m.method !== "tools/call") return m.id === undefined ? undefined : say({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no such method" } });
    if (o.call) return reply(o.call(m.params?.name ?? "", m.params?.arguments ?? {}));
    switch (m.params?.name) {
      case "echo":
        return reply(text(JSON.stringify(m.params.arguments)));
      case "grow":
        extra = true;
        say({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        return reply(text("grown"));
      case "fail":
        return reply(text("it went wrong", { isError: true }));
      case "helper": {
        const helper = Bun.spawn(["sh", "-c", "trap '' TERM; echo on; sleep 60"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
        helper.unref();
        return void helper.stdout.getReader().read().then(() => reply(text(String(helper.pid))));
      }
      case "slow":
        return;
      case "die":
        console.error("Segmentation something");
        process.exit(3);
        break;
      case "big":
        return reply(text(`start${"x".repeat(100_000)}end`));
      case "picture":
        return reply({ content: [{ type: "image", mimeType: "image/png", data: PNG }, { type: "audio", mimeType: "audio/wav", data: "aGk=" }, { type: "resource", resource: { uri: "a://b", text: "inside" } }] });
      case "env":
        return reply(text(JSON.stringify({ cwd: process.cwd(), key: process.env.ANTHROPIC_AUTH_TOKEN ?? null, own: process.env.OWN ?? null, cancelled })));
    }
    say({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "no such tool" } });
  };
  return { take, cancelled };
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "die") {
    console.error("no licence found");
    process.exit(1);
  }
  let there = mode !== "later";
  const server = fakeMcp(mode === "helpers" ? { tools: [tool("helper"), tool("die")] } : mode === "later" ? { tools: () => (there ? [tool("echo")] : []) } : {});
  const look = there
    ? undefined
    : setInterval(async () => {
        if (!(await Bun.file(process.argv[3]!).exists()) || there) return;
        there = true;
        clearInterval(look);
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
      }, 10);
  console.log("Fake server 1.0 ready");
  for await (const line of console) {
    if (mode !== "mute") server.take(JSON.parse(line), (m) => console.log(JSON.stringify(m)));
  }
  process.exit(0);
}
