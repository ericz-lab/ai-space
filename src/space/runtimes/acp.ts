import { isFields } from "../decode.ts";
import { ACP_AUTH_REQUIRED, AcpError, AcpPeer } from "./acp-peer.ts";
import { type AcpAbout, type AcpAgent, acpHello, AcpLive, levelFor, readAcpTranscript } from "./acp-live.ts";
import { LivePool, runApart } from "./live.ts";
import { Unsupported, type AcpSpec, type AgentOutcome, type ChatCallbacks, type ChatFeatures, type ChatHandle, type ChatTurn, type RuntimeAdapter } from "./types.ts";

/**
 * Any agent that speaks the Agent Client Protocol, as runtimes.yaml declares it (docs/runtimes.md#acp-agents):
 * chat and agent runs, each a prompt in a session of its process (acp-live.ts). No answers to apps: the
 * protocol has no request without an agent's own tools and prompt around it.
 */

const agentOf = (spec: AcpSpec): AcpAgent => ({ name: spec.name, cmd: [...spec.bin, ...spec.args], label: spec.title, env: spec.env, modes: spec.modes });

export function createAcp(spec: AcpSpec, limits: Pick<AcpAgent, "initMs" | "sessionMs"> = {}): RuntimeAdapter {
  const agent = { ...agentOf(spec), ...limits };
  const live = new LivePool();
  // Until a process of the agent was there, what the configuration says of it.
  let about: AcpAbout = { plan: !!spec.modes.plan, effort: false };
  const open = (turn: ChatTurn) => new AcpLive(agent, turn, (a) => (about = a));

  const chat = (turn: ChatTurn, cb: ChatCallbacks): ChatHandle => {
    try {
      // Said before a process is started for nothing.
      levelFor(agent, turn.permissionMode, turn.interactive === true);
      return turn.interactive ? live.run(turn, cb, () => open(turn)) : runApart(turn, cb, open(turn));
    } catch (e) {
      queueMicrotask(() => cb.onFinish((e as Error).message));
      return { kill: () => {} };
    }
  };

  return {
    name: spec.name,
    kind: "acp",
    backend: "local",
    capabilities: { complete: false, agent: true, chat: true },
    get features(): ChatFeatures {
      return { ...about, steer: false, fork: false, compact: false, aside: false };
    },

    complete: () => Promise.reject(new Unsupported(spec.name, "completions")),

    runAgent: (run) =>
      new Promise<AgentOutcome>((resolve) => {
        const lines: string[] = [];
        // The answer is what it said after its last call.
        let answer: string[] = [];
        const turn: ChatTurn = { message: run.prompt, cwd: run.cwd, env: run.env, ...(run.model ? { model: run.model } : {}), ...(run.permissionMode ? { permissionMode: run.permissionMode } : {}) };
        const handle = chat(turn, {
          onEvent: (line) => {
            const ev: unknown = JSON.parse(line);
            if (!isFields(ev) || ev.type === "stream_event") return;
            lines.push(line);
            const blocks = isFields(ev.message) && Array.isArray(ev.message.content) ? ev.message.content : [];
            for (const b of blocks) {
              if (!isFields(b)) continue;
              if (b.type === "tool_use") answer = [];
              if (b.type === "text" && typeof b.text === "string") answer.push(b.text);
            }
          },
          onFinish: (error) => {
            run.signal.removeEventListener("abort", stop);
            const output = lines.join("\n");
            if (run.signal.aborted) return resolve({ ok: false, error: "timed out", output, timedOut: true, backend: "local" });
            const text = answer.join("\n\n").trim();
            resolve({ ok: error === null, ...(error !== null ? { error } : {}), output, ...(text ? { text } : {}), timedOut: false, backend: "local" });
          },
        });
        const stop = () => handle.kill();
        if (run.signal.aborted) stop();
        else run.signal.addEventListener("abort", stop, { once: true });
      }),

    chat,
    warm(turn) {
      try {
        levelFor(agent, turn.permissionMode, true);
        live.warm(turn, () => open(turn));
      } catch {
        /* the turn itself says why */
      }
    },
    closeLive: () => live.closeAll(),
    retireLive: () => live.retire(),
    closeLiveSession: (sid) => live.closeSession(sid),
    transcript: (cwd, sid) => readAcpTranscript(agent, cwd, sid),
  };
}

export type AcpProbe = { signedIn?: boolean; detail?: string; probeTimedOut?: true };

/**
 * Whether the command is an ACP agent and, where it tells (`auth/status`), signed in. No session is
 * opened and no model asked. Silence about the sign-in stays silence: only a turn shows it then.
 */
export async function probeAcp(spec: AcpSpec, env: Record<string, string | undefined>, cwd: string, ms = 30_000): Promise<AcpProbe> {
  const agent = agentOf(spec);
  let peer: AcpPeer | undefined;
  let gone = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    peer = new AcpPeer({ cmd: agent.cmd, cwd, env: { ...env, ...agent.env }, label: agent.label, unexplained: "error", tree: true, onNotify: () => {}, onRequest: () => false, onExit: (why) => (gone = why) });
    const p = peer;
    const late = new Promise<AcpProbe>((resolve) => (timer = setTimeout(() => resolve({ probeTimedOut: true, detail: `${agent.label}: no answer within ${ms / 1000}s` }), ms)));
    const ask = async (): Promise<AcpProbe> => {
      const init = await acpHello(p, agent.label, ms + 1000);
      const caps = init.agentCapabilities;
      if (!isFields(caps) || !isFields(caps.auth) || !caps.auth.status) return {};
      const status = await p.call("auth/status", {});
      if (status.state === "authenticated" || status.state === "not_required") return { signedIn: true };
      return status.state === "unauthenticated" ? { signedIn: false, detail: `${agent.label} is not signed in` } : {};
    };
    return await Promise.race([ask(), late]);
  } catch (e) {
    if (e instanceof AcpError && e.code === ACP_AUTH_REQUIRED) return { signedIn: false, detail: e.message.slice(0, 200) };
    return { detail: (gone || (e as Error).message).slice(0, 200) };
  } finally {
    clearTimeout(timer);
    peer?.close();
  }
}

