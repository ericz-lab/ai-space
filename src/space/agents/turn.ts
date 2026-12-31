import { decode, lenient, object, string } from "../decode.ts";
import type { Handler } from "../http.ts";
import type { ChatImage } from "./images.ts";
import type { RunTrigger } from "./runs.ts";

/**
 * A chat turn started in process: a request to the agents' own chat route
 * (`POST /api/agents/:app/:agent/chat`), called as a function, read for its run's id (`x-run-id`) or
 * its refusal; the stream itself is let go, the run goes on. Orders, groups, delegations, inbox
 * replies and the Fix Engineer start their turns this way, so each turn is an ordinary background
 * run the panel lists.
 *
 * What a caller in process tells the route beyond the body (the delegation a turn works for, no run
 * token, the run's trigger) rides on the request object, set here and read by the route through
 * `turnOptions`: a request from outside cannot carry it. Pure: no Bun or Node imports.
 */

/**
 * The runtime a run records that has none behind it: ai-space opened it to ask the person something before a turn
 * may start, or to show why one did not (runs.ts `ask`, `refuse`). Not a name `runtimes.yaml` allows: a runtime called
 * `space` had its turns taken for these, without a time limit or a usage row, and their answers left off the page.
 */
export const NO_RUNTIME = "(none)";

/** An agent id's parts: `app/name` split at its first slash (`name` empty when there is none). */
export function agentParts(id: string): { app: string; name: string } {
  const i = id.indexOf("/");
  return i < 0 ? { app: id, name: "" } : { app: id.slice(0, i), name: id.slice(i + 1) };
}

/** The body the chat route reads (`src/space/agents/api.ts`). */
export type TurnBody = {
  message: string;
  images?: ChatImage[];
  sessionId?: string;
  /** A conversation of the list instead (conversations/service.ts `turn`): the route looks up what it goes on with. */
  conversationId?: string;
  fork?: boolean;
  model?: string;
  permissionMode?: string;
  effort?: string;
  interactive?: boolean;
  /** The Develop session a Developer turn works in (docs/develop.md#the-chat-route). */
  develop?: number;
  /** A child another Space started here (docs/orders.md#on-another-machine): its turn gets no run token, so it starts none itself. */
  delegated?: boolean;
};

/** What only a caller in process may tell the chat route. */
export type TurnOptions = {
  /** The delegation this turn works for: its run token is tied to it, for `space worktree` (docs/worktrees.md). */
  delegation?: number;
  /** No run token at all: a group's turn, where a member hands over with @, not by delegating (orders/groups.ts). */
  noRunToken?: boolean;
  /** A turn ai-space starts itself, in a mode nobody picked in a message box: held to the level the person set (docs/permissions.md#the-level). */
  held?: boolean;
  /** Why the run started, when the person did not start it (a delegation's result). */
  trigger?: RunTrigger;
  /** No turn: only its process is started, for the message the person is writing (the `warm` route). */
  warm?: boolean;
};

/** Where the options sit on the request (tests read them there too). */
const KEYS = { delegation: "spaceDelegation", noRunToken: "spaceNoRunToken", trigger: "spaceTrigger", held: "spaceHeld", warm: "spaceWarm" } as const;
const TRIGGERS: readonly RunTrigger[] = ["user", "background", "delegation"];

/** The chat route for a service of ai-space whose turns are all `held`. */
export const heldChat = (chat: Handler): Handler => (req, server) => chat(Object.assign(req, { [KEYS.held]: true }), server);

/** The chat route asked for the process of a turn alone. */
export const warmChat = (chat: Handler): Handler => (req, server) => chat(Object.assign(req, { [KEYS.warm]: true }), server);

/** The options a caller in process set on `req`; none on a request from outside. */
export function turnOptions(req: Request): TurnOptions {
  const delegation: unknown = Reflect.get(req, KEYS.delegation);
  const trigger = TRIGGERS.find((t) => t === Reflect.get(req, KEYS.trigger));
  return {
    ...(typeof delegation === "number" ? { delegation } : {}),
    ...(Reflect.get(req, KEYS.noRunToken) === true ? { noRunToken: true } : {}),
    ...(Reflect.get(req, KEYS.held) === true ? { held: true } : {}),
    ...(trigger ? { trigger } : {}),
    ...(Reflect.get(req, KEYS.warm) === true ? { warm: true } : {}),
  };
}

/** A turn that started (its run's id), or the route's refusal: its status, its reason, the answer's text. */
export type TurnStart =
  | { started: true; runId: string }
  | {
      started: false;
      status: number;
      /** 409: a turn runs on the session already. */
      busy: boolean;
      /** The JSON answer's `error`, else the answer's text; may be empty. */
      reason: string;
      /** The answer's text as it came. */
      text: string;
    };

/** An error answer's message, when it has one. */
const errorAnswer = object({ error: lenient(string) });

/** The reason in a refusal's text: its `error` when it is a JSON object with a string one, else the text. */
function reasonOf(text: string): string {
  try {
    return decode(text, errorAnswer, "the turn's refusal").error ?? text;
  } catch {
    return text;
  }
}

/** A chat route's answer (in process or a peer's) read as a turn start; a started run's stream is let go. */
export async function turnAnswer(res: Response): Promise<TurnStart> {
  const runId = res.headers.get("x-run-id");
  if (res.ok && runId) {
    await res.body?.cancel().catch(() => {});
    return { started: true, runId };
  }
  const text = await res.text().catch(() => "");
  return { started: false, status: res.status, busy: res.status === 409, reason: reasonOf(text), text };
}

/** Start a turn of `agentId` through the chat route `chat`, called in process. A throw of `chat` is not caught. */
export async function startTurn(chat: Handler, agentId: string, body: TurnBody, opts: TurnOptions = {}): Promise<TurnStart> {
  const { app, name } = agentParts(agentId);
  const req = Object.assign(new Request(`http://space.local/api/agents/${app}/${name}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), {
    params: { app, agent: name },
    ...(opts.delegation !== undefined ? { [KEYS.delegation]: opts.delegation } : {}),
    ...(opts.noRunToken ? { [KEYS.noRunToken]: true } : {}),
    ...(opts.trigger ? { [KEYS.trigger]: opts.trigger } : {}),
  });
  return turnAnswer(await chat(req));
}
