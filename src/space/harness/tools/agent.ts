import type { AgentKind } from "../agents.ts";
import type { Tool } from "../types.ts";
import { defineTool } from "./define.ts";

/** `kinds` are described to the model as they are now: a tool that changes during a conversation would empty the vendor's cache. */
export function agentTool(kinds: AgentKind[]): Tool {
  return defineTool({
    name: "Agent",
    description: `Starts an agent that does one task with a context of its own, and gives you its report.
Kinds (subagent_type):
${kinds.map((k) => `- ${k.name}: ${k.description.replace(/\s+/g, " ").slice(0, 400)}`).join("\n")}

When to use it: a search over many files of which you need only the answer; parts of the work that do not depend on each other; or when the person asks for agents.
When not: to read a file you know, or for something two or three calls of your own do. That is faster yourself.
- The agent knows nothing of this conversation. Write into prompt everything it needs: the goal, the paths, what you know already, and what its report must contain.
- To run several at the same time, make several Agent calls in one answer. Give them different files to change.
- The person does not see the report. Tell them what matters in it.
- Do not do the agent's task again yourself. Check the changes it made before you call them done.
- An agent that has ended still knows what it read: SendMessage with to its name asks it more.`,
    params: {
      description: { type: "string", required: true, about: "3 to 5 words for the person, for example \"Find the retry code\"", also: ["title"] },
      prompt: { type: "string", required: true, about: "The whole task for the agent, with everything it has to know", also: ["task", "message", "instructions"] },
      subagent_type: { type: "string", about: "The kind of agent. Default: general.", also: ["type", "agent_type", "kind"] },
      name: { type: "string", about: "A short name for it, to send it messages. One is given when you leave it out." },
      model: { type: "string", about: "Leave it out: the agent uses your model. Only when the person asked for another one." },
      run_in_background: { type: "boolean", about: "true: go on at once; the report comes by itself later. Only when you have other work meanwhile. Once your turn has ended nobody can be asked: what needs the person's permission is then refused, so an agent that must ask runs in the foreground." },
      isolation: { type: "string", values: ["worktree"], about: "\"worktree\": it works in a git worktree on a branch of its own, made for it, and not in your folder. Always set it when the agent is to work in a worktree or apart from the person's files: writing so in the prompt alone gives it none. Else leave it out." },
    },
    parallel: true,
    // What the agent then does is asked for call by call, under the same permissions.
    access: () => ({ kind: "none" }),
    run: (input, ctx) =>
      ctx.spawnAgent({
        description: input.description,
        prompt: input.prompt,
        ...(input.subagent_type ? { type: input.subagent_type } : {}),
        ...(input.name ? { name: input.name } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.run_in_background ? { background: true } : {}),
        ...(input.isolation ? { isolation: "worktree" as const } : {}),
        toolUseId: ctx.toolUseId,
      }),
  });
}
