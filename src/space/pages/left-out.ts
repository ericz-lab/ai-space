/**
 * What is never published with a page: hidden files and well-known secrets. Pages are public by
 * default and a folder is published whole, so its `.env` would be one address away. The command leaves
 * them out before sending (src/cli/pages.ts); the Server does it again for every upload, a zip and the
 * browser's included (`Store.publish`). Versions already stored are served as they are.
 */

/** Names of files that hold keys or passwords, without a dot in front. */
const SECRET = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:env|p12|pfx|ppk|keystore|jks|kdbx)|credentials\.json|client_secret.*\.json|service[-_]account.*\.json)$/i;
/** Names that are a private key or something harmless (a certificate, a Keynote file): the content says which. */
const MAYBE_KEY = /\.(?:pem|key)$/i;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** Files the system or a tool leaves behind: dropped without a word. */
export const JUNK = /(^|\/)(\.DS_Store|Thumbs\.db|__MACOSX(\/.*)?|\.git(\/.*)?)$/;

/** The hidden or secret part of a path inside a page (`.vscode/` of `.vscode/a.json`), else null. `.well-known` is made to be served. */
export function leftOutPath(path: string): string | null {
  const parts = path.split("/");
  const i = parts.findIndex((s) => s.startsWith(".") && s !== ".well-known");
  if (i >= 0) return parts.slice(0, i + 1).join("/") + (i < parts.length - 1 ? "/" : "");
  return SECRET.test(parts.at(-1)!) ? path : null;
}

/** Whether only the content of the file says if it is a secret (`holdsPrivateKey`). */
export const maybeKey = (path: string) => MAYBE_KEY.test(path);

export const holdsPrivateKey = (bytes: Uint8Array) => PRIVATE_KEY.test(new TextDecoder().decode(bytes.subarray(0, 65_536)));

/** The warning's code. */
export const LEFT_OUT = "left_out";
const SHOWN = 8;

/** Said to whoever published, with the first few names. */
export function leftOutText(paths: string[]): string {
  const more = paths.length - SHOWN;
  return `left out of the page: ${paths.slice(0, SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""} (hidden files and secrets are never published)`;
}

/** Splits an upload into what is published and what is not. The paths are clean (`cleanPath`); a folder that holds everything does not count. */
export function leaveOut<F extends { path: string; bytes: Uint8Array }>(files: F[]): { files: F[]; left: string[] } {
  const top = files[0]?.path.split("/")[0] ?? "";
  const skip = files.every((f) => f.path.startsWith(`${top}/`)) ? top.length + 1 : 0;
  const left = new Set<string>();
  const kept = files.filter((f) => {
    const path = f.path.slice(skip);
    const out = leftOutPath(path) ?? (maybeKey(path) && holdsPrivateKey(f.bytes) ? path : null);
    if (out !== null) left.add(out);
    return out === null;
  });
  return { files: kept, left: [...left].sort() };
}
