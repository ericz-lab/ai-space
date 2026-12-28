#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isLong, playLong } from "./testing-long.ts";

/**
 * Stand-in `agy` CLI for tests: supports `--version`, `--help`, `models`,
 * headless `--input-format stream-json --output-format stream-json`, and `acp`
 * (ACP JSON-RPC over stdio), and `conversations clean --yes <id>`, which adds the id to `$FAKE_AGY_CLEANED`.
 * Over ACP `/compact` answers with no word, or, with words after it, one line about them, as agy 1.6.4 does.
 * `fakeAgyBin()` returns the command array.
 *
 * For a Server that runs on it (`bun run e2e`), through the environment:
 *   FAKE_AGY_SESSION=unique  each conversation gets an id of its own, and what `acp` said in it is
 *                            kept in the home folder and played back by `session/load`
 *   FAKE_AGY_LOAD_MS=<ms>    how long `session/load` takes; the real one takes seconds
 * There a prompt `long:<rounds>:<ms>` plays a long turn (testing-long.ts).
 */

export function fakeAgyBin(): string[] {
  return [process.execPath, fileURLToPath(import.meta.url)];
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv[0] === "acp") {
    await runAcp(argv.slice(1));
  } else if (argv[0] === "conversations" && process.env.FAKE_AGY_CLEANED) {
    appendFileSync(process.env.FAKE_AGY_CLEANED, `${argv.slice(1).join(" ")}\n`);
  } else if (argv.includes("--version")) {
    console.log("1.5.25");
  } else if (argv.includes("--help")) {
    console.log("Usage of agy:\n  --model  Model for the current CLI session\nAvailable subcommands:\n  acp  Start the Agent Client Protocol (ACP) stdio server");
  } else if (argv[0] === "models") {
    if (process.env.FAKE_AGY_SIGNED_OUT === "1") {
      console.error("Fetching available models...");
      console.error("Error: Please sign in to view available models. Launch the CLI without arguments to sign in.");
      process.exit(1);
    }
    console.error("Fetching available models...");
    console.log("gemini-4-neon-high\tGemini 4 Neon (High)");
    console.log("gemini-4-carbon-medium\tGemini 4 Carbon (Medium)");
    console.log("gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)");
  } else {
    await runHeadless(argv);
  }
}

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Like agy 1.5: `agentMode` in `--settings` is "" (Default) or a mode name; anything else is refused. */
function settingsMode(settings: string | undefined): string {
  if (settings === undefined) return "auto";
  const agentMode = (JSON.parse(settings) as { agentMode?: unknown }).agentMode;
  if (agentMode === undefined) return "auto";
  if (agentMode === "") return "default";
  if (agentMode === "accept-edits" || agentMode === "auto" || agentMode === "plan") return agentMode;
  console.error(`Error: --settings: invalid value for setting "agentMode": agentMode: unrecognized value ${JSON.stringify(agentMode)}`);
  process.exit(1);
}

async function runHeadless(argv: string[]): Promise<void> {
  const stdin = await new Response(Bun.stdin.stream()).text();
  const lines = stdin.split("\n").map((l) => l.trim()).filter(Boolean);
  let prompt = "";
  if (lines.length) {
    try {
      const msg = JSON.parse(lines[0]!) as { event?: string; message?: { content?: string } };
      prompt = typeof msg.message?.content === "string" ? msg.message.content : "";
    } catch {
      console.error("invalid stream-json input");
      process.exit(1);
    }
  }
  const sid = flagValue(argv, "--conversation") ?? "agy-conv-0001";
  const model = flagValue(argv, "--model");
  const effort = flagValue(argv, "--effort");
  const mode = argv.includes("--dangerously-skip-permissions")
    ? "always-proceed"
    : flagValue(argv, "--mode") ?? settingsMode(flagValue(argv, "--settings"));

  const emit = (ev: unknown) => console.log(JSON.stringify(ev));
  emit({ event: "init", conversation_id: sid, init: { cwd: process.cwd(), ...(model ? { model } : {}), permission_mode: mode } });

  if (prompt === "sleep") {
    await Bun.sleep(10_000);
    return;
  }
  if (prompt === "fail") {
    emit({ event: "result", result: { conversation_id: sid, status: "ERROR", response: "", error: "simulated failure", usage: { input_tokens: 10, output_tokens: 0, cache_read_tokens: 0 } } });
    process.exit(1);
  }
  if (prompt === "tool") {
    emit({
      event: "step_update",
      step_update: {
        conversation_id: sid,
        step_index: 1,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "echo hi" } },
      },
    });
    emit({
      event: "step_update",
      step_update: {
        conversation_id: sid,
        step_index: 1,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "echo hi" }, output: "hi\n" },
      },
    });
    emit({ event: "step_update", step_update: { conversation_id: sid, step_index: 2, state: "DONE", step_type: "agent_response", text_delta: "done" } });
    emit({ event: "result", result: { conversation_id: sid, status: "SUCCESS", response: "done", usage: { input_tokens: 120, output_tokens: 15, cache_read_tokens: 40 } } });
    return;
  }
  const reply = [
    `echo: ${prompt}`,
    ...(model ? [`model: ${model}`] : []),
    ...(effort ? [`effort: ${effort}`] : []),
    `mode: ${mode}`,
    `slashOff: ${argv.includes("--disable-slash-commands")}`,
  ].join("\n");
  emit({ event: "step_update", step_update: { conversation_id: sid, step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: reply.slice(0, 8) } });
  emit({ event: "step_update", step_update: { conversation_id: sid, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: reply.slice(8) } });
  emit({ event: "result", result: { conversation_id: sid, status: "SUCCESS", response: reply, usage: { input_tokens: 100, output_tokens: 25, cache_read_tokens: 60 } } });
}

// ------------------------------------------------------------------ fake ACP server

type Rpc = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };

async function runAcp(argv: string[]): Promise<void> {
  const bypass = argv.includes("--dangerously-skip-permissions");
  const allowImages = process.env.FAKE_AGY_ACP_IMAGES !== "0";
  const unique = process.env.FAKE_AGY_SESSION === "unique";
  let sid = unique ? crypto.randomUUID() : "agy-acp-0001";
  const kept = (id: string) => join(homedir(), `.fake-agy-${id}.json`);
  const past = (id: string): Record<string, unknown>[] => (unique && existsSync(kept(id)) ? JSON.parse(readFileSync(kept(id), "utf8")) : []);
  const keep = (u: Record<string, unknown>) => {
    if (unique) writeFileSync(kept(sid), JSON.stringify([...past(sid), u]));
  };
  let model = "gemini-4-neon-high";
  let mode = "default";
  let effort = "high";
  let persona = "";
  let activePrompt: { id: number | string; timer?: ReturnType<typeof setTimeout> } | null = null;
  let pendingPerm: { rpcId: number; resolve: (outcome: string) => void } | null = null;
  let serverReqId = 100;

  const send = (m: unknown) => {
    process.stdout.write(JSON.stringify(m) + "\n");
  };
  const update = (u: Record<string, unknown>, store = true) => {
    if (store) keep(u);
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: u } });
  };

  const reader = Bun.stdin.stream().getReader();
  const dec = new TextDecoder();
  let buf = "";

  const handle = (m: Rpc) => {
    if (m.id !== undefined && !m.method && pendingPerm && Number(m.id) === pendingPerm.rpcId) {
      const outcome = (m.result?.outcome as { outcome?: string; optionId?: string } | undefined)?.optionId ?? (m.result?.outcome as { outcome?: string } | undefined)?.outcome ?? "cancelled";
      const p = pendingPerm;
      pendingPerm = null;
      p.resolve(outcome);
      return;
    }
    if (m.method === "initialize") {
      return send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: allowImages, audio: false },
            sessionCapabilities: { resume: {}, close: {}, load: {} },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" },
        },
      });
    }
    if (m.method === "session/new") {
      const meta = m.params?._meta as { systemPrompt?: { append?: string } } | undefined;
      persona = meta?.systemPrompt?.append ?? "";
      return send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          sessionId: sid,
          models: { currentModelId: model },
          modes: { currentModeId: mode },
          configOptions: [{ id: "thought_level", currentValue: effort }],
        },
      });
    }
    if (m.method === "session/resume" || m.method === "session/fork") {
      sid = `${String(m.params?.sessionId ?? sid)}${m.method === "session/fork" ? "-fork" : ""}`;
      update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact the conversation" }] });
      return send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          sessionId: sid,
          models: { currentModelId: model },
          modes: { currentModeId: mode },
          configOptions: [{ id: "thought_level", currentValue: effort }],
        },
      });
    }
    if (m.method === "session/load") {
      const wanted = String(m.params?.sessionId ?? "");
      if (wanted === "missing-session-0001") {
        return send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "session not found" } });
      }
      sid = wanted;
      if (unique) {
        setTimeout(() => {
          for (const u of past(wanted)) update(u, false);
          send({ jsonrpc: "2.0", id: m.id, result: {} });
        }, Number(process.env.FAKE_AGY_LOAD_MS ?? 0));
        return;
      }
      if (wanted === "agy-compacted-01") {
        const said = (sessionUpdate: string, text: string) => update({ sessionUpdate, content: { type: "text", text } });
        said("user_message_chunk", "/compact");
        said("agent_message_chunk", "Nothing to compact.");
        said("user_message_chunk", "one");
        said("agent_message_chunk", "1");
        said("user_message_chunk", "/compact");
        said("user_message_chunk", "two");
        said("agent_message_chunk", "2");
        said("user_message_chunk", "/compact");
        said("user_message_chunk", " keep two");
        said("agent_message_chunk", "Kept.");
        return send({ jsonrpc: "2.0", id: m.id, result: {} });
      }
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "What files are here?" } });
      update({ sessionUpdate: "tool_call", toolCallId: "tc-load-1", name: "list_dir", title: "list_dir", rawInput: { path: "." } });
      update({ sessionUpdate: "tool_call_update", toolCallId: "tc-load-1", status: "completed", rawOutput: "README.md" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "There is README.md." } });
      return send({ jsonrpc: "2.0", id: m.id, result: {} });
    }
    if (m.method === "session/set_model") {
      model = String(m.params?.modelId ?? model);
      return send({ jsonrpc: "2.0", id: m.id, result: {} });
    }
    if (m.method === "session/set_mode") {
      mode = String(m.params?.modeId ?? mode);
      return send({ jsonrpc: "2.0", id: m.id, result: {} });
    }
    if (m.method === "session/set_config_option") {
      if (m.params?.configId === "thought_level") {
        if (model === "gemini-pro-orchestrator") {
          return send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "effort not adjustable" } });
        }
        effort = String(m.params.value);
      }
      return send({ jsonrpc: "2.0", id: m.id, result: {} });
    }
    if (m.method === "session/cancel") {
      if (activePrompt) {
        clearTimeout(activePrompt.timer);
        const id = activePrompt.id;
        activePrompt = null;
        send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      }
      return;
    }
    if (m.method === "session/close") {
      return send({ jsonrpc: "2.0", id: m.id, result: {} });
    }
    if (m.method === "session/prompt") {
      const blocks = (Array.isArray(m.params?.prompt) ? m.params!.prompt : []) as { type?: string; text?: string; mimeType?: string }[];
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
      const images = blocks.filter((b) => b.type === "image");
      keep({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
      if (text === "hold") {
        activePrompt = { id: m.id! };
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } });
        activePrompt.timer = setTimeout(() => {
          if (!activePrompt) return;
          const id = activePrompt.id;
          activePrompt = null;
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        }, 10_000);
        return;
      }
      if (isLong(text)) {
        const mine = { id: m.id! };
        activePrompt = mine;
        void playLong(text, {
          delta: (t) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } }),
          said: () => {},
          call: (id, command) => update({ sessionUpdate: "tool_call", toolCallId: id, name: "run_command", title: "run_command", rawInput: { command } }),
          result: (id, _command, output) => update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "text", text: output }] }),
          hear: () => {},
          going: () => activePrompt === mine,
        }).then((whole) => {
          if (!whole) return;
          activePrompt = null;
          send({ jsonrpc: "2.0", id: mine.id, result: { stopReason: "end_turn" } });
        });
        return;
      }
      if (text === "chunks") {
        // Gemini streams a reply in pieces cut mid-line and mid-word, a tool call between two messages.
        for (const piece of ["Intro\n\n> line one\n>\n> 这", "件事值得思考。\n> **来源**", ": 44572051942"]) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: piece } });
        update({ sessionUpdate: "tool_call", toolCallId: "tc-c", name: "run_command", title: "run_command", rawInput: { command: "true" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "tc-c", status: "completed", content: [{ type: "text", text: "" }] });
        for (const piece of ["Done", "."]) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: piece } });
        return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      }
      if (text.startsWith("/compact")) {
        if (text !== "/compact") update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `kept:${text.slice(9)}` } });
        update({ sessionUpdate: "usage_update", used: 9000, size: 100_000 });
        return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      }
      if (text === "usage") {
        update({ sessionUpdate: "usage_update", used: 5000, size: 100_000 });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "used" } });
        return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      }
      if (text === "refuse") {
        return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "refusal" } });
      }
      if (text === "tool") {
        update({ sessionUpdate: "tool_call", toolCallId: "tc-1", name: "run_command", title: "run_command", rawInput: { command: "echo hi" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", content: [{ type: "text", text: "hi" }] });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "tool done" } });
        return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      }
      if (text.startsWith("approve:")) {
        const cmd = text.slice("approve:".length);
        update({ sessionUpdate: "tool_call", toolCallId: "tc-perm", name: "run_command", title: cmd, rawInput: { command: cmd, description: "run test command" } });
        const rpcId = ++serverReqId;
        pendingPerm = {
          rpcId,
          resolve: (choice) => {
            update({ sessionUpdate: "tool_call_update", toolCallId: "tc-perm", status: choice === "allow_once" ? "completed" : "failed", rawOutput: choice });
            update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `decision:${choice}` } });
            send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          },
        };
        send({
          jsonrpc: "2.0",
          id: rpcId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc-perm" },
            options: [
              { optionId: "allow_once", kind: "allow_once" },
              { optionId: "reject_once", kind: "reject_once" },
            ],
          },
        });
        return;
      }
      const reply = [
        `echo: ${text}`,
        `model: ${model}`,
        `mode: ${mode}`,
        `effort: ${effort}`,
        `bypass: ${bypass}`,
        ...(persona ? [`persona: ${persona}`] : []),
        ...(images.length ? [`images: ${images.map((i) => i.mimeType).join(",")}`] : []),
        `[pid:${process.pid}]`,
      ].join("\n");
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        handle(JSON.parse(line) as Rpc);
      } catch {
        /* ignore */
      }
    }
  }
}
