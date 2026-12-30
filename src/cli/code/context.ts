import { type Fields, fieldsOrNull } from "../../space/decode.ts";

/** How full the context window is, as the runtime's own events say it; nothing is estimated. */
export type Context = { tokens?: number; window?: number; model?: string };

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** What is known after one more event of a run, as the panel's ring reads it (`readUsage` in src/web/develop/develop-composer-rules.ts). */
export function contextAfter(before: Context, ev: Fields): Context {
  if (ev.type === "assistant" && !ev.parent_tool_use_id) {
    const message = fieldsOrNull(ev.message);
    const usage = fieldsOrNull(message?.usage);
    const tokens = count(usage?.input_tokens) + count(usage?.cache_creation_input_tokens) + count(usage?.cache_read_input_tokens) + count(usage?.output_tokens);
    return tokens ? { ...before, tokens, ...(typeof message?.model === "string" ? { model: message.model } : {}) } : before;
  }
  // The next request tells the new size.
  if (ev.type === "system" && ev.subtype === "compact_boundary") return { ...before, tokens: 0 };
  // Codex says both itself, during the turn and at its end (space/runtimes/codex-live.ts).
  const own = ev.type === "system" && ev.subtype === "context_usage" ? ev : ev.type === "result" ? fieldsOrNull(ev.context) : null;
  // Claude Code lists the window of each model the conversation used.
  const models = ev.type === "result" ? fieldsOrNull(ev.modelUsage) : null;
  const model = fieldsOrNull(models && ((before.model !== undefined && models[before.model]) || Object.values(models)[0]));
  const tokens = count(own?.tokens);
  const window = count(own?.window) || count(model?.contextWindow);
  return tokens || window ? { ...before, ...(tokens ? { tokens } : {}), ...(window ? { window } : {}) } : before;
}
