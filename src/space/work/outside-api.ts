import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bearer, tokenEquals } from "../auth/caller.ts";
import { type Handler, error, mayTakeLong } from "../http.ts";
import type { Heard, OutsideSessions } from "./outside.ts";

/**
 * Where the hooks of the Claude Code plugin report (docs/work.md#work-started-outside-ai-space):
 *
 *   POST /api/work/outside   a hook's input as Claude Code gave it; `x-claude-pid`; for a permission request `x-ask`,
 *                            its own name, and `x-ask-tries`, over 0 when the Server went away while it waited.
 *                            Empty, or for a permission request the hook's output, once the person answered
 *
 * It takes one token, which is good for nothing else. The Server keeps it with the address in
 * `<workspace>/run/claude-hook` (mode 0600), a curl config the hook hands to curl: the token is in no command line.
 */

export const HOOK_PATH = "/api/work/outside";
const MAX_BYTES = 8_000_000;

export const hookFile = (home: string) => join(home, "run", "claude-hook");

/** The token of the file, or a new one: a hook that waits over a restart still has the right one. */
export async function hookToken(home: string): Promise<string> {
  const text = await Bun.file(hookFile(home)).text().catch(() => "");
  return /Bearer ([\w-]{43})"/.exec(text)?.[1] ?? randomBytes(32).toString("base64url");
}

export async function writeHookFile(home: string, base: string, token: string): Promise<void> {
  const path = hookFile(home);
  await mkdir(join(home, "run"), { recursive: true });
  await writeFile(path, `url = "${base}${HOOK_PATH}"\nheader = "Authorization: Bearer ${token}"\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}

/** What the hook prints for Claude Code; nothing leaves its own prompt to decide. */
function output(heard: Heard): Response {
  if (heard === null) return new Response(null, { status: 204 });
  const decision = heard === "allow" ? { behavior: "allow" } : { behavior: "deny", message: "The person refused this from afar, on the Progress page of AI Space." };
  return Response.json({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
}

export function createOutsideRoutes(opts: { sessions: OutsideSessions; token: string }): Record<string, { POST: Handler }> {
  return {
    [HOOK_PATH]: {
      POST: async (req, server) => {
        if (!tokenEquals(bearer(req), opts.token)) return error(401, "this route is for the hooks of the Claude Code plugin");
        if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) return error(413, "the report is too large");
        const pid = Number(req.headers.get("x-claude-pid"));
        const ask = req.headers.get("x-ask");
        try {
          const raw: unknown = await req.json();
          mayTakeLong(req, server);
          return output(await opts.sessions.report(raw, { pid: Number.isSafeInteger(pid) && pid > 1 ? pid : null, ...(ask && ask.length <= 80 ? { ask, again: Number(req.headers.get("x-ask-tries")) > 0 } : {}), gone: req.signal }));
        } catch (e) {
          return error(400, e instanceof Error ? e.message : String(e));
        }
      },
    },
  };
}
