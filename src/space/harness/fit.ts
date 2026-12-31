import { compactSession, contextTokens, needsCompact, trimOldResults } from "./compact.ts";
import type { LoopOptions } from "./loop.ts";
import type { Effort, Message, ModelClient, Session, Todo, ToolSpec } from "./types.ts";

/** Keeps one session within its model's window (compact.ts). */
export class Fit implements NonNullable<LoopOptions["compaction"]> {
  /** Results cut short once stay cut, so that what was sent stays the same; the session keeps them for its copies and the next process. */
  private readonly trimmed: Set<string>;
  private sent: Message[] | undefined;

  constructor(
    private readonly session: Session,
    private readonly o: { client: ModelClient; env: Record<string, string | undefined>; model(): string; effort(): Effort | undefined; todos(): Todo[] },
  ) {
    this.trimmed = new Set(session.entries().flatMap((e) => (e.type === "trimmed" ? e.ids : [])));
  }

  messages(system: string[], tools: ToolSpec[]): Message[] {
    const { env, model } = this.o;
    const known = this.trimmed.size;
    this.sent = trimOldResults(this.session.context(), { tokens: contextTokens(this.session, system, tools), trimmed: this.trimmed, model: model(), env });
    if (this.trimmed.size > known) this.session.append({ type: "trimmed", ids: [...this.trimmed].slice(known) });
    return this.sent;
  }

  due(system: string[], tools: ToolSpec[]): boolean {
    return needsCompact(this.session, { model: this.o.model(), env: this.o.env, system, tools });
  }

  async run(system: string[], tools: ToolSpec[], signal: AbortSignal, by: { trigger: "manual" | "auto"; focus?: string } = { trigger: "auto" }): Promise<{ preTokens: number }> {
    const { client, env, model, effort, todos } = this.o;
    const level = effort();
    return compactSession(this.session, { client, env, model: model(), system, tools, signal, todos: todos(), messages: this.messages(system, tools), trigger: by.trigger, ...(by.focus ? { focus: by.focus } : {}), ...(level ? { effort: level } : {}) });
  }
}
