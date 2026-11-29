/**
 * The token the client adds to its pages' and its own requests' user agent, so the Space knows a
 * page runs in a desktop client (src/space/feedback/client.ts `clientOf`). `AISpaceDesktop/<v>`
 * always; on Windows and Linux also `AISpaceWindows/<v>` or `AISpaceLinux/<v>` (the tokens the
 * retired native clients of those systems sent), which `clientOf` reads first, so a page reports
 * "Windows client" or "Linux client" there instead of "Mac client".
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
