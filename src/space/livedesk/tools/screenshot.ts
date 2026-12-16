/**
 * `screenshot()` (docs/livedesk.md#reading-the-screen-three-layers): asks for the sharp layer now. The
 * session core sends it after the tool ends, once per batch, so this only raises the flag.
 */
import type { Tool } from "../types.ts";

export const screenshotTool: Tool = {
  decl: {
    name: "screenshot",
    description:
      "Get a sharp screenshot of the whole screen now, for small text or exact positions the live view blurs. Actions already send one after they run. Example: screenshot({})",
    parameters: { type: "object", properties: {} },
  },
  scheduling: "when_idle",
  lane: "serial",
  effect: "none",
  async run(_args, ctx) {
    ctx.wantScreenshot();
    return { ok: true };
  },
};
