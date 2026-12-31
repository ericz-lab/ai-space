import type { Task } from "../types.ts";
import { basics, permissions } from "./basics.ts";
import { codeLarge } from "./code-large.ts";
import { codeSmall } from "./code-small.ts";
import { conversation, guidance } from "./conversation.ts";
import { team } from "./team.ts";

/** Every task, in the order of docs/harness.md. */
export const TASKS: Task[] = [...basics, ...permissions, ...conversation, ...guidance, ...team, ...codeSmall, ...codeLarge];
