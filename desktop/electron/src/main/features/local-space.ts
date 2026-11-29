/**
 * This computer's Space (docs/electron-desktop.md#this-computers-space): the Server the client
 * carries, installed and managed here (src/main/local-space.ts).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { app } from "electron";
import type { Ctx } from "../ctx.ts";
import { LocalSpace } from "../local-space.ts";

/** The payload: `--payload=<dir>`, else the package's resources/space (a development run has none). */
export function payloadDirOf(ctx: Pick<Ctx, "flags">): string | undefined {
  if (ctx.flags.payload) return ctx.flags.payload;
  return app.isPackaged ? join(process.resourcesPath, "space") : undefined;
}

/**
 * The client's LocalSpace. A run with `--local-ports` (screenshots, tests) is a sandbox: it asks
 * only those ports and the payload's own `space`, never this computer's installed release.
 */
export function localSpaceOf(ctx: Pick<Ctx, "flags" | "platform" | "log">): LocalSpace {
  const dir = payloadDirOf(ctx);
  return new LocalSpace({
    platform: ctx.platform,
    home: homedir(),
    env: process.env,
    ...(dir ? { payloadDir: dir } : {}),
    ...(ctx.flags.localPorts ? { ports: ctx.flags.localPorts, sandbox: true } : {}),
    log: ctx.log,
  });
}
