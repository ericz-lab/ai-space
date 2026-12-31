import type { Tool } from "../types.ts";
import { agentTool } from "./agent.ts";
import { sessionTools, type SessionToolsOptions } from "./sessions.ts";
import { swarmTools } from "./swarm.ts";

/** The tools for working with other agents: Agent, StartSession, ListSessions, SendMessage, Swarm, Board. */
export const teamTools = (opts: SessionToolsOptions): Tool[] => [agentTool(opts.spawner.kinds()), ...sessionTools(opts), ...swarmTools(opts.spawner)];
