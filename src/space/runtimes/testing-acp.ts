#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Fields, isFields } from "../decode.ts";

/**
 * Stand-in for an agent that speaks the Agent Client Protocol (version 1), for tests. The prompt is
 * the script: each of its lines is one step, so a test says what the agent does next to what it expects.
 *
 *   say <text>            a piece of the answer            think <text>     a thought
 *   part <id> <text>      a piece of message <id>          plan a|b|c       a plan, `a` done, `b` under way
 *   tool <command>        a command run and finished       diff <path>      a file changed
 *   odd <json>            asks once for a named tool with this input and the title "Do it"
 *   ask <kinds> <command> request permission; <kinds> are option kinds with commas between
 *   mode <id>             the agent changes its own mode   raw <line>       a line of stdout as it is
 *   hold                  wait for `session/cancel`        deaf             wait and ignore it
 *   crash <words>         stderr, then exit 3              fail <words>     answer with an error
 *   stop <reason>         end with that stop reason        echo             what it was told and set to
 *
 * What it announces comes from `$FAKE_ACP` (JSON, `FakeAcp`); `$FAKE_ACP_LOG` gets each request's
 * method and params. `session/load` plays back `$FAKE_ACP_PAST` (updates, one JSON per line).
 */
export type FakeAcp = {
  version?: number;
  /** Which of `resume`, `load`, `close`, `systemPrompt`, `additionalDirectories`, `image` it has; all but none. */
  can?: string[];
  /** Modes and models as config options (the default) or the older session fields. */
  older?: boolean;
  modes?: string[];
  models?: string[];
  efforts?: string[];
  /** It takes a config option and does not change it: any, or those of one category. */
  stubborn?: boolean | string;
  signedOut?: boolean;
  auth?: string;
  /** The session is refused with this error, after these words on stderr. */
  refuses?: { message: string; data?: unknown; log?: string };
  /** Nothing is ever answered. */
  silent?: boolean;
  sid?: string;
};

export const fakeAcpBin = (): string[] => [process.execPath, fileURLToPath(import.meta.url)];

if (import.meta.main) await run(process.env.FAKE_ACP ? (JSON.parse(process.env.FAKE_ACP) as FakeAcp) : {});

async function run(as: FakeAcp): Promise<void> {
  if (process.argv.includes("--version")) return console.log("fake-acp 1.2.3");
  const can = (what: string) => (as.can ?? ["resume", "load", "close", "image"]).includes(what);
  const sid = as.sid ?? "acp_session_0001";
  const now = { mode: as.modes?.[0] ?? "", model: as.models?.[0] ?? "", thought_level: as.efforts?.[0] ?? "" };
  let told: Fields = {};
  let serial = 100;
  let cancelled: (() => void) | undefined;
  const answers = new Map<number, (outcome: string) => void>();

  const line = (text: string): void => void process.stdout.write(`${text}\n`);
  const send = (m: Fields) => line(JSON.stringify({ jsonrpc: "2.0", ...m }));
  const update = (u: Fields) => send({ method: "session/update", params: { sessionId: sid, update: u } });
  const words = (text: string) => ({ type: "text", text });

  const configOptions = () =>
    as.older
      ? undefined
      : ([["mode", as.modes], ["model", as.models], ["thought_level", as.efforts]] as const).flatMap(([category, list]) =>
          list ? [{ id: `cfg-${category}`, category, type: "select", currentValue: now[category], options: category === "model" ? [{ group: "g", name: "G", options: list.map((value) => ({ value, name: value })) }] : list.map((value) => ({ value, name: value })) }] : [],
        );
  const session = () => ({
    ...(as.older && as.modes ? { modes: { currentModeId: now.mode, availableModes: as.modes.map((id) => ({ id, name: id })) } } : {}),
    ...(as.older && as.models ? { models: { currentModelId: now.model, availableModels: as.models.map((modelId) => ({ modelId, name: modelId })) } } : {}),
    ...(configOptions() ? { configOptions: configOptions() } : {}),
  });

  /** One prompt, played line by line; its stop reason, or an error's words. */
  async function play(prompt: unknown[]): Promise<{ stop: string } | { error: string }> {
    const texts = prompt.flatMap((b) => (isFields(b) && typeof b.text === "string" ? [b.text] : []));
    const said = texts.join("");
    const script = said.replace(/^<space-instructions>[\s\S]*<\/space-instructions>\s*/, "");
    let calls = 0;
    for (const step of script.split("\n")) {
      const [, verb = "", rest = ""] = /^(\S+) ?([\s\S]*)$/.exec(step) ?? [];
      if (verb === "say") update({ sessionUpdate: "agent_message_chunk", content: words(rest) });
      if (verb === "part") update({ sessionUpdate: "agent_message_chunk", messageId: rest.split(" ")[0], content: words(rest.slice(rest.indexOf(" ") + 1)) });
      if (verb === "think") update({ sessionUpdate: "agent_thought_chunk", content: words(rest) });
      if (verb === "plan") update({ sessionUpdate: "plan", entries: rest.split("|").map((content, i) => ({ content, priority: "medium", status: i === 0 ? "completed" : i === 1 ? "in_progress" : "pending" })) });
      if (verb === "raw") line(rest);
      if (verb === "stop") return { stop: rest };
      if (verb === "fail") return { error: rest };
      if (verb === "mode") {
        now.mode = rest;
        update({ sessionUpdate: "current_mode_update", currentModeId: rest });
      }
      if (verb === "crash") {
        console.error(rest);
        process.exit(3);
      }
      if (verb === "tool") {
        const toolCallId = `call-${++calls}`;
        update({ sessionUpdate: "tool_call", toolCallId, title: rest, kind: "execute", status: "pending", rawInput: { command: rest } });
        update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
        update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "content", content: words(`ran ${rest}`) }] });
      }
      if (verb === "diff") {
        const toolCallId = `call-${++calls}`;
        update({ sessionUpdate: "tool_call", toolCallId, title: `Edit ${rest}`, kind: "edit", status: "in_progress", locations: [{ path: rest }] });
        update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "diff", path: rest, oldText: "a", newText: "b" }] });
      }
      if (verb === "odd") send({ id: ++serial, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "odd", name: "run_it", title: "Do it", kind: "execute", rawInput: JSON.parse(rest) }, options: [{ optionId: "y", name: "y", kind: "allow_once" }] } });
      if (verb === "ask") {
        const [kinds = "", ...command] = rest.split(" ");
        const toolCallId = `call-${++calls}`;
        const id = ++serial;
        // As some agents do: the request itself is the first word of the call.
        send({ id, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId, title: `Run ${command.join(" ")}`, kind: "execute", rawInput: { command: command.join(" ") } }, options: kinds.split(",").filter(Boolean).map((kind, i) => ({ optionId: `opt-${i}-${kind}`, name: `${kind} ${i}`, kind })) } });
        const outcome = await new Promise<string>((resolve) => answers.set(id, resolve));
        const yes = outcome.includes("allow");
        update({ sessionUpdate: "tool_call_update", toolCallId, status: yes ? "completed" : "failed", rawOutput: outcome });
        update({ sessionUpdate: "agent_message_chunk", content: words(`outcome:${outcome}`) });
        if (outcome === "cancelled") return { stop: "cancelled" };
      }
      if (verb === "hold") {
        await new Promise<void>((resolve) => (cancelled = resolve));
        return { stop: "cancelled" };
      }
      if (verb === "deaf") await new Promise(() => {});
      if (verb === "echo") update({ sessionUpdate: "agent_message_chunk", content: words(JSON.stringify({ ...now, pid: process.pid, told, said, blocks: prompt.map((b) => (isFields(b) ? b.type : "")), env: process.env.FAKE_ACP_ENV })) });
    }
    return { stop: "end_turn" };
  }

  function handle(m: Fields): void {
    const params = isFields(m.params) ? m.params : {};
    if (process.env.FAKE_ACP_LOG && m.method) writeFileSync(process.env.FAKE_ACP_LOG, `${JSON.stringify({ method: m.method, params })}\n`, { flag: "a" });
    const answer = (result: unknown) => send({ id: m.id, result });
    const refuse = (code: number, message: string) => send({ id: m.id, error: { code, message } });
    if (!m.method) {
      const result = isFields(m.result) && isFields(m.result.outcome) ? m.result.outcome : {};
      answers.get(Number(m.id))?.(String(result.optionId ?? result.outcome ?? "error"));
      return;
    }
    if (as.silent) return;
    switch (m.method) {
      case "initialize":
        return answer({
          protocolVersion: as.version ?? 1,
          agentCapabilities: {
            loadSession: can("load"),
            promptCapabilities: { image: can("image") },
            ...(as.auth ? { auth: { status: {} } } : {}),
            sessionCapabilities: Object.fromEntries(["resume", "close", "systemPrompt", "additionalDirectories"].filter(can).map((c) => [c, {}])),
          },
          authMethods: [{ id: "browser", name: "Sign in with a browser" }],
        });
      case "auth/status":
        return answer({ state: as.auth });
      case "session/new":
      case "session/resume":
        if (as.refuses) {
          if (as.refuses.log) console.error(as.refuses.log);
          return send({ id: m.id, error: { code: -32603, message: as.refuses.message, ...(as.refuses.data === undefined ? {} : { data: as.refuses.data }) } });
        }
        if (as.signedOut) return refuse(-32000, "Authentication required");
        told = params;
        update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review the change", input: { hint: "what to look at" } }] });
        return answer({ ...(m.method === "session/new" ? { sessionId: sid } : {}), ...session() });
      case "session/load": {
        const past = process.env.FAKE_ACP_PAST;
        if (!past || !existsSync(past)) return refuse(-32002, "no such session");
        told = params;
        for (const u of readFileSync(past, "utf8").split("\n").filter(Boolean)) update(JSON.parse(u));
        return answer(session());
      }
      case "session/set_mode":
        now.mode = String(params.modeId);
        return answer({});
      case "session/set_model":
        now.model = String(params.modelId);
        return answer({});
      case "session/set_config_option": {
        const category = String(params.configId).replace("cfg-", "");
        if (as.stubborn !== true && as.stubborn !== category && (category === "mode" || category === "model" || category === "thought_level")) now[category] = String(params.value);
        return answer({ configOptions: configOptions() });
      }
      case "session/close":
        return answer({});
      case "session/cancel":
        return cancelled?.();
      case "session/prompt":
        void play(Array.isArray(params.prompt) ? params.prompt : []).then((end) => ("error" in end ? refuse(-32603, end.error) : answer({ stopReason: end.stop })));
        return;
      default:
        return refuse(-32601, "method not found");
    }
  }

  for await (const l of console) if (l.trim()) handle(JSON.parse(l));
  process.exit(0);
}
