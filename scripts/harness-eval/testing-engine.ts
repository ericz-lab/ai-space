#!/usr/bin/env bun
/**
 * A stand-in for an engine in the eval's own tests: speaks the `stream-json` protocol and does what the message
 * says, one line at a time, without a model.
 *
 *   say <text>            an assistant's text
 *   call <Tool> <json>    a tool call and its result; `call! …` one whose result is an error
 *   both <Tool> <json>    a call of the same answer as the one before
 *   hold <Tool> <ms>      a call that takes so long, without a word meanwhile
 *   ask <Tool> <json>     asks the person first; says what they answered
 *   wait                  until another message or a stop comes; says what came
 *   model                 one call of the model at ANTHROPIC_BASE_URL; says its status
 *   child                 leaves a command running
 *   die | garbage         ends the process | prints a line that is not JSON
 */
import * as d from "../../src/space/decode.ts";

const out = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`);
const at = Bun.argv.indexOf("--resume");
const session = at > 0 && !Bun.argv.includes("--fork-session") ? Bun.argv[at + 1]! : crypto.randomUUID();
const inbox: string[] = [];
let arrived: () => void = () => {};
const answers = new Map<string, (response: d.Fields) => void>();
let serial = 0;
let answer = 0;

const assistant = (content: object[]) => out({ type: "assistant", session_id: session, message: { id: `m${answer}`, role: "assistant", content } });
const next = () => (inbox.length ? Promise.resolve() : new Promise<void>((resolve) => { arrived = resolve; }));

async function step(line: string): Promise<void> {
  const [, verb = "", tool = "", rest = ""] = /^(\S+)(?:\s+(\S+))?\s*(.*)$/.exec(line) ?? [];
  if (verb !== "both") answer++;
  if (verb === "say") assistant([{ type: "text", text: line.slice(4) }]);
  if (verb.startsWith("call") || verb === "both") {
    const id = `t${++serial}`;
    assistant([{ type: "tool_use", id, name: tool, input: d.decode(rest || "{}", d.fields, "the call") }]);
    out({ type: "user", session_id: session, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done", ...(verb === "call!" ? { is_error: true } : {}) }] } });
  }
  if (verb === "hold") {
    const id = `t${++serial}`;
    assistant([{ type: "tool_use", id, name: tool, input: {} }]);
    await Promise.race([Bun.sleep(Number(rest)), next()]);
    inbox.length = 0;
    out({ type: "user", session_id: session, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done" }] } });
  }
  if (verb === "ask") {
    const id = `r${++serial}`;
    out({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: tool, input: d.decode(rest || "{}", d.fields, "the call") } });
    assistant([{ type: "text", text: JSON.stringify(await new Promise<d.Fields>((resolve) => answers.set(id, resolve))) }]);
  }
  if (verb === "wait") {
    await next();
    assistant([{ type: "text", text: `came: ${inbox.shift()}` }]);
  }
  if (verb === "model") {
    const r = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}` }, body: JSON.stringify({ model: Bun.argv[Bun.argv.indexOf("--model") + 1], tools: [{}], messages: [] }) });
    await r.text();
    assistant([{ type: "text", text: `status ${r.status}` }]);
  }
  if (verb === "child") Bun.spawn(["sleep", "61"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  if (verb === "die") process.exit(3);
  if (verb === "garbage") process.stdout.write("not a line of the protocol\n");
}

let turns = Promise.resolve();
let busy = false;
let rest = "";
const decoder = new TextDecoder();
const stdin = Bun.stdin.stream().getReader();
for (let chunk = await stdin.read(); !chunk.done; chunk = await stdin.read()) {
  const lines = (rest + decoder.decode(chunk.value, { stream: true })).split("\n");
  rest = lines.pop()!;
  for (const line of lines) {
    const raw = d.decode(line, d.fields, "stdin");
    const request = d.fieldsOrNull(raw.request);
    if (raw.type === "control_response") {
      const r = d.fieldsOrNull(raw.response);
      answers.get(String(r?.request_id))?.(d.fieldsOrNull(r?.response) ?? {});
    } else if (raw.type === "control_request") {
      out({ type: "control_response", response: { subtype: "success", request_id: raw.request_id, response: { got: request?.subtype } } });
      if (request?.subtype === "interrupt") inbox.push("stop"), arrived();
    } else if (raw.type === "user") {
      const text = String(d.fieldsOrNull(raw.message)?.content);
      if (!text.startsWith("/")) out({ type: "user", session_id: session, isReplay: true, message: { role: "user", content: text } });
      if (busy) {
        inbox.push(text);
        arrived();
        continue;
      }
      busy = true;
      turns = turns.then(async () => {
        for (const l of text.split("\n")) await step(l);
        busy = false;
        out({ type: "result", subtype: "success", is_error: false, session_id: session, result: "" });
      });
    }
  }
}
