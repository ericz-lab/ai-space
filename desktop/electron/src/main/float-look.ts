import { nativeTheme } from "electron";
import type { FloatLook } from "../shared/panel-look.ts";
import type { Ctx } from "./ctx.ts";

/** How a window that floats over other apps looks: as the page of the Space on show says it looks; the page draws the panel's default when none has said so. */
export function floatLook(ctx: Ctx): FloatLook {
  const id = ctx.spaces.selected()?.conn.id;
  const look = (id && !ctx.flags.theme && ctx.spaces.shellSay(id)?.look) || null;
  return { dark: look ? look.scheme === "dark" : nativeTheme.shouldUseDarkColors, look };
}
