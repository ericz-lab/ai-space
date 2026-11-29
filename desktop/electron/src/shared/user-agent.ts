/**
 * The token the client adds to its pages' and its own requests' user agent, so the Space knows a
 * page runs in a desktop client (src/space/feedback/client.ts `clientOf`). `AISpaceDesktop/<v>`
 * always, as the brief of this client and the Mac client have it; on Windows and Linux also the
 * token those systems' native clients send (`AISpaceWindows`, `AISpaceLinux`), which `clientOf`
 * reads first, so a page reports the right client there instead of "Mac client".
 */
import type { Platform } from "./platform.ts";

export function clientTokens(version: string, platform: Platform): string {
  const v = version.replace(/[^\w.+-]/g, "") || "dev";
  const own = platform === "win32" ? ` AISpaceWindows/${v}` : platform === "linux" ? ` AISpaceLinux/${v}` : "";
  return `AISpaceDesktop/${v}${own}`;
}

/** Chromium's own user agent without Electron's and the app's product tokens, plus the client's. */
export function userAgent(base: string, version: string, platform: Platform): string {
  const plain = base
    .split(" ")
    .filter((p) => !/^(Electron|ai-space-desktop|AI Space|AISpace\w*)\//i.test(p))
    .join(" ");
  return `${plain} ${clientTokens(version, platform)}`;
}
