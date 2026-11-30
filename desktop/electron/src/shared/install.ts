/**
 * How the client runs the installer of the Server it carries (src/main/local-space.ts): the archive's
 * `install.sh` with bash on macOS and Linux, its `install.ps1` with Windows PowerShell on Windows.
 */
import type { Platform } from "./platform.ts";

/** Windows PowerShell by its full path: every Windows has it, and a GUI app's PATH may not. */
export const powerShell = (systemRoot?: string | null) => `${(systemRoot?.trim() || "C:\\Windows").replace(/\\+$/, "")}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;

/** The command that runs the unpacked archive's installer. */
export function installCommand(platform: Platform, file: string, systemRoot?: string | null): string[] {
  if (platform === "win32") return [powerShell(systemRoot), "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file];
  return platform === "darwin" ? ["/bin/bash", file] : ["bash", file];
}

/** A GUI app's PATH is bare on macOS; the installer needs tar, curl and launchctl. */
export function installPath(platform: Platform, current: string | undefined): string | undefined {
  if (platform !== "darwin") return current;
  return ["/usr/bin", "/bin", "/usr/sbin", "/sbin", current].filter(Boolean).join(":");
}
