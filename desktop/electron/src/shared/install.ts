/**
 * The one-command installer per system (docs/release.md#one-command-install): `install.sh` run by
 * bash on macOS and Linux (core's `installerUrl` / `installerCommand`, desktop/linux/src/core/
 * first-launch.ts), `install.ps1` run by Windows PowerShell on Windows (the Windows client's
 * `ServiceInstaller`). `AI_SPACE_DOWNLOAD` names a mirror or a folder, which the installers read too.
 */
import { installerCommand, installerUrl } from "../../../linux/src/core/first-launch.ts";
import type { Platform } from "./platform.ts";

export const LATEST_BASE = "https://github.com/ericz-lab/ai-space/releases/latest/download";

export function scriptName(platform: Platform): string {
  return platform === "win32" ? "install.ps1" : "install.sh";
}

/** Where the installer comes from: `<base>/install.ps1` on Windows, core's rule elsewhere. */
export function installerSource(platform: Platform, downloadBase?: string | null): string {
  if (platform !== "win32") return installerUrl(downloadBase);
  const base = downloadBase?.trim().replace(/[/\\]+$/, "");
  return `${base || LATEST_BASE}/${scriptName(platform)}`;
}

/** Windows PowerShell by its full path: every Windows has it, and a GUI app's PATH may not. */
export const powerShell = (systemRoot?: string | null) => `${(systemRoot?.trim() || "C:\\Windows").replace(/\\+$/, "")}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;

/** The command that runs the downloaded installer. */
export function installCommand(platform: Platform, file: string, systemRoot?: string | null): string[] {
  if (platform === "win32") return [powerShell(systemRoot), "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file];
  return platform === "darwin" ? ["/bin/bash", file] : installerCommand(file);
}

/** A GUI app's PATH is bare on macOS; the installer needs curl, tar and launchctl. */
export function installPath(platform: Platform, current: string | undefined): string | undefined {
  if (platform !== "darwin") return current;
  return ["/usr/bin", "/bin", "/usr/sbin", "/sbin", current].filter(Boolean).join(":");
}

/** Why a download is not the installer: a shell script starts with `#!`; a PowerShell script is text, not an HTML error page. */
export function scriptProblem(platform: Platform, status: number, text: string): string | undefined {
  if (status < 200 || status >= 300) return `HTTP ${status}`;
  if (platform === "win32") return /^\s*</.test(text) || !text.trim() ? "not a PowerShell script" : undefined;
  return text.startsWith("#!") ? undefined : "not a shell script";
}
