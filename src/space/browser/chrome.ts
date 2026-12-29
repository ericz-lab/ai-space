import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Cdp } from "./cdp.ts";

/** Starting the machine's own Chrome or Chromium, headless, on an account's profile (docs/browser.md#accounts). */

const MAC = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"];
const NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];

/** `SPACE_BROWSER_CHROME`, then the usual places; undefined when the machine has none. */
export function findChrome(env: Record<string, string | undefined>): string | undefined {
  const set = env.SPACE_BROWSER_CHROME?.trim();
  if (set) return existsSync(set) ? set : undefined;
  return MAC.find((p) => existsSync(p)) ?? NAMES.map((n) => Bun.which(n)).find((p) => p !== null) ?? undefined;
}

export type Chrome = { cdp: Cdp; close(): Promise<void> };

/** Only what a browser needs: none of the Space's tokens reach it. */
const ENV = ["HOME", "PATH", "LANG", "LC_ALL", "TZ", "TMPDIR", "XDG_RUNTIME_DIR"];

export async function launchChrome(binary: string, profile: string, env: Record<string, string | undefined>, onExit: () => void): Promise<Chrome> {
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const portFile = join(profile, "DevToolsActivePort");
  rmSync(portFile, { force: true });
  const proc = Bun.spawn([
    binary, "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-updater-scheduler", "--disable-component-update",
    // The profile's folder is the protection (0700): a server has no keychain to ask, and a Mac's would ask the person.
    "--use-mock-keychain", "--password-store=basic", "--mute-audio", "--window-size=1280,800", "about:blank",
  ], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: Object.fromEntries(ENV.flatMap((k) => (env[k] ? [[k, env[k]]] : []))) });

  const kill = async () => {
    if (proc.exitCode !== null) return;
    proc.kill();
    if (!(await Promise.race([proc.exited.then(() => true), Bun.sleep(3000).then(() => false)]))) proc.kill(9);
    await proc.exited;
  };
  try {
    const deadline = Date.now() + 20_000;
    let lines: string[] = [];
    while (!lines[1]) {
      if (proc.exitCode !== null) throw new Error(`the browser did not start (exit ${proc.exitCode}); is another one using this account?`);
      if (Date.now() > deadline) throw new Error("the browser did not start in time");
      await Bun.sleep(50);
      if (existsSync(portFile)) lines = readFileSync(portFile, "utf8").trim().split("\n");
    }
    const cdp = await Cdp.connect(`ws://127.0.0.1:${lines[0]}${lines[1]}`, onExit);
    return {
      cdp,
      // Asked to close, Chrome writes its cookies first; killed, it may lose the last half minute.
      close: async () => {
        await cdp.send("Browser.close").catch(() => undefined);
        await Promise.race([proc.exited, Bun.sleep(5000)]);
        await kill();
      },
    };
  } catch (e) {
    await kill();
    throw e;
  }
}
