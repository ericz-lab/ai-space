import { type Permission, createSession, patchSession, sessionPost } from "../develop/develop-api.ts";
import { AnswerLost, type Post, type Send } from "../send-once.ts";

/** What a first message says when its project's session has no answer: the message itself never left. */
export const NOT_BEGUN = "No answer came while the project's conversation was made, so your message was not sent.";

type Chosen = { model: string | null; permission: Permission; effort: string | null };

/**
 * The Develop session a first message in a project begins in. It is made before the message leaves, by a request of its
 * own, and one start makes one: a message that was refused or taken back leaves it for the next try, also where the
 * answer never came (docs/unified-shell.md#a-message-on-a-bad-line).
 */
export class StartSession {
  private made: { at: string; post: Post; chosen: string; id?: number } | null = null;

  /** The session on `project` of `machine`, with what is chosen now. */
  async take(project: number, machine: string | null, chosen: Chosen, send: Send): Promise<number> {
    const at = `${machine ?? ""}:${project}`, now = JSON.stringify(chosen);
    if (this.made?.at !== at) this.made = { at, post: sessionPost({ project, mode: "checkout", ...chosen }, machine), chosen: now };
    const made = this.made;
    if (made.id === undefined) {
      try {
        made.id = await createSession(made.post, send);
      } catch (e) {
        const lost = e instanceof AnswerLost;
        // Refused, or with a machine that can never say: the next try is a request of its own.
        if (!lost || e.unsure) this.made = null;
        throw lost ? new Error(NOT_BEGUN) : e;
      }
    }
    // On a peer the turn itself carries what was chosen since.
    if (!machine && made.chosen !== now) {
      await patchSession(made.id, chosen);
      made.chosen = now;
    }
    return made.id;
  }
}
