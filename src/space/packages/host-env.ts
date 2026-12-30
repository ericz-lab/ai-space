/**
 * What a package app's process gets of the Space's own environment (docs/app-packages.md#package-process-lifecycle):
 * who the user is, the language, and the way out to the network, without which the `git`, `ssh` or
 * `claude` an app calls fails although it works in a terminal. An allowlist, never the rest: the
 * Space's environment also holds the operator's keys and tokens.
 */

type Env = Record<string, string | undefined>;

const PROXY = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
/** The same for every process of the user, whoever starts it. */
const SHARED = [
  "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TZ",
  "NO_PROXY", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO",
];
/** What launchd and systemd give a service themselves, and a child of the Space only gets from it. */
const SESSION = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"];
const WINDOWS = [
  "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)",
  "SystemRoot", "SystemDrive", "ComSpec", "PATHEXT", "TEMP", "TMP",
];

/** `http://user:password@proxy` names a password: such a proxy is not handed on. */
function holdsCredentials(proxy: string): boolean {
  return proxy.includes("@");
}

/** For an app that runs as a service of its own: language, proxy and certificates. */
export function serviceHostEnv(env: Env = process.env): Record<string, string> {
  return pick(env, [...SHARED, ...PROXY]);
}

/** For an app that runs as a child of the Space: the user's home, name and temporary directory too. */
export function childHostEnv(env: Env = process.env, platform: string = process.platform): Record<string, string> {
  return pick(env, [...SHARED, ...PROXY, ...SESSION, ...(platform === "win32" ? WINDOWS : [])]);
}

function pick(env: Env, names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = env[name];
    if (value && !(PROXY.includes(name) && holdsCredentials(value))) out[name] = value;
  }
  return out;
}
