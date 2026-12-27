import { homedir } from "node:os";
import { type Env, pathOf, withPath, withUserToolDirs } from "../host-tools.ts";

/** What signing in to an agent CLI (login.ts) and installing one (install.ts) have in common: the vendor's own program, run for the person. */

/** Where these programs come from and lead to. */
const VENDOR_HOSTS = ["claude.ai", "claude.com", "anthropic.com", "openai.com", "chatgpt.com"];

export function isVendorPage(address: string): boolean {
  const url = URL.parse(address);
  return url?.protocol === "https:" && VENDOR_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`));
}

/** The person's home, and the environment without ai-space's own settings and tokens, with their tool directories on the PATH. */
export function personsEnv(env: Env, home = env.HOME?.trim() || homedir()): { home: string; env: Env } {
  const own = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("SPACE_"))) as Env;
  return { home, env: withPath(own, withUserToolDirs(pathOf(env) ?? "/usr/bin:/bin", home)) };
}

/** The last thing it said, without addresses and anything that looks like a code or a token. */
export function lastWords(text: string): string | undefined {
  const line = text.split("\n").map((l) => l.trim()).filter(Boolean).pop();
  return line?.replace(/https?:\/\/\S+/g, "…").replace(/[A-Za-z0-9_~+/=-]{20,}|\b[A-Z0-9]{4,8}-[A-Z0-9]{4,8}\b/g, "…").slice(0, 200) || undefined;
}
