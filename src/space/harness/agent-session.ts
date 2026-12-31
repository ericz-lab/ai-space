import type { Message, Session, SessionStore, Todo } from "./types.ts";

/** A subagent's messages as a session: kept in memory, and in the array its keeper holds (agents.ts). */
export class AgentSession implements Session {
  readonly head: Session["head"];
  private readonly inner: Session;
  /** How many of `messages` the inner session has. */
  private known = 0;

  constructor(
    store: SessionStore,
    cwd: string,
    private readonly messages: Message[],
  ) {
    this.inner = store.fork(store.create({ cwd }), { keep: false });
    this.head = this.inner.head;
    this.sync();
  }

  /** Takes in what its keeper added between two runs. */
  sync(): void {
    for (const message of this.messages.slice(this.known)) this.inner.append({ type: "message", message });
    this.known = this.messages.length;
  }

  get todos(): Todo[] {
    const last = this.inner.entries().findLast((e) => e.type === "todos");
    return last?.type === "todos" ? last.todos : [];
  }

  entries() {
    return this.inner.entries();
  }
  context(): Message[] {
    return this.inner.context();
  }
  append(given: Parameters<Session["append"]>[0]) {
    const entry = this.inner.append(given);
    if (entry.type === "message") this.messages.push(entry.message);
    if (entry.type === "compact") this.messages.splice(0, this.messages.length, ...this.inner.context());
    this.known = this.messages.length;
    return entry;
  }
}
