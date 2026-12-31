import { join } from "node:path";
import { createSessionStore } from "../harness/session.ts";
import type { SessionEntry } from "../harness/types.ts";
import { resolveHome } from "../workspace.ts";
import { type ClaudeLine, claudeMessages, SESSION_ID_RE } from "./transcripts.ts";
import type { TranscriptMessage } from "./types.ts";

/**
 * The Space harness's own records of a conversation (docs/harness.md#files), as lines of a Claude Code
 * transcript: whatever reads those (the panel's history, Develop's page and its rewind) then reads both.
 */

/** Where the harness keeps its sessions: `SPACE_HARNESS_HOME`, else in the workspace. */
export const harnessHome = (env: Record<string, string | undefined> = process.env): string => env.SPACE_HARNESS_HOME?.trim() || join(resolveHome(env), "harness");

export type HarnessLine = ClaudeLine & { uuid: string; timestamp: string };

/** A conversation's lines, oldest first; null when the harness has no such session. */
export function readHarnessLines(cwd: string, sid: string, home = harnessHome()): HarnessLine[] | null {
  if (!SESSION_ID_RE.test(sid)) return null;
  const session = createSessionStore(home).open(cwd, sid);
  return session ? harnessLines(session.entries()) : null;
}

export async function readHarnessTranscript(cwd: string, sid: string, home?: string): Promise<TranscriptMessage[] | null> {
  const lines = readHarnessLines(cwd, sid, home);
  return lines && claudeMessages(lines);
}

export function harnessLines(entries: readonly SessionEntry[]): HarnessLine[] {
  return entries.flatMap((e): HarnessLine[] => {
    const line = { uuid: e.uuid, timestamp: e.at };
    // The list of steps is drawn from the calls that wrote it; what is trimmed for the model stays whole for the person.
    if (e.type === "todos" || e.type === "trimmed") return [];
    if (e.type === "compact") return [{ ...line, type: "system", subtype: "compact_boundary", compactMetadata: { trigger: e.trigger, preTokens: e.preTokens } }];
    const { role, content } = e.message;
    if (role === "assistant") return [{ ...line, type: "assistant", message: { model: e.model, content } }];
    const words = content.filter((b) => b.type !== "tool_result");
    if (e.steer) {
      const results = content.filter((b) => b.type === "tool_result");
      return [
        ...(results.length ? [{ ...line, type: "user", message: { content: results } }] : []),
        { ...line, type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: words } },
      ];
    }
    if (!e.meta) return [{ ...line, type: "user", message: { content } }];
    // Of what the harness says to the model, the person is shown a background job's report only.
    const text = words.map((b) => (b.type === "text" ? b.text : "")).join("").trimStart();
    if (text.startsWith("<task-notification>")) return [{ ...line, type: "user", message: { content: text } }];
    return [{ ...line, type: "user", isMeta: true, message: { content } }];
  });
}
