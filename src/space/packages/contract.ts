/** Pure validation for package format 1. See docs/app-packages.md. No files are executed here. */
import { boolean, choice, type Decoder, fail, integer, mapping, text } from "../decode.ts";

export const PACKAGE_FORMAT = 1;
export const PACKAGE_API = 1;
export const MAX_FILES = 100_000;
export const MAX_UNPACKED_BYTES = 4 * 1024 ** 3;
export const MAX_METADATA_BYTES = 32 * 1024 ** 2;

export type PackageTarget = { os: "any" | "linux" | "darwin"; arch: "any" | "x64" | "arm64" };
export type PackageFile = { path: string; size: number; sha256: string; executable: boolean };
export type PackageIndex = {
  format: 1;
  target: PackageTarget;
  sourceIncluded: boolean;
  files: PackageFile[];
};

/** Paths are app-relative POSIX paths, not URLs. Reject aliases before accessing any filesystem. */
export function packagePath(raw: unknown, where = "path"): string {
  const value = text(raw, where, 1024);
  if (!/^[A-Za-z0-9_@.+/-]+$/.test(value) || value.startsWith("/") || value.split("/").some((p) => !p || p === "." || p === ".." || p.endsWith("."))) {
    fail(where, "must be a canonical relative package path");
  }
  return value;
}

/** Release versions deliberately use a small, deterministic grammar; no ranges or implicit latest. */
export function releaseVersion(raw: unknown, where = "version"): string {
  const value = text(raw, where, 80);
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value) || value.split(".").some((v) => !Number.isSafeInteger(Number(v)))) {
    fail(where, "must be a numeric major.minor.patch release");
  }
  return value;
}

export function parsePackageIndex(raw: unknown): PackageIndex {
  const doc = mapping(raw, "package", ["format", "target", "sourceIncluded", "files"]);
  if (doc.format !== PACKAGE_FORMAT) fail("format", `is an unsupported package format: ${String(doc.format)}`);
  const target = mapping(doc.target, "target", ["os", "arch"]);
  const os = choice(target.os, "target.os", ["any", "linux", "darwin"]);
  const arch = choice(target.arch, "target.arch", ["any", "x64", "arm64"]);
  if ((os === "any") !== (arch === "any")) fail("target", "must use any for both os and arch (a portable package) or for neither");
  const sourceIncluded = boolean(doc.sourceIncluded, "sourceIncluded");
  if (!Array.isArray(doc.files) || !doc.files.length || doc.files.length > MAX_FILES) fail("files", `must contain 1 to ${MAX_FILES} entries`);
  const paths = new Set<string>();
  let total = 0;
  const files = doc.files.map((raw, i): PackageFile => {
    const at = `files[${i}]`;
    const f = mapping(raw, at, ["path", "size", "sha256", "executable"]);
    const path = packagePath(f.path, `${at}.path`);
    // Case-insensitive hosts must see the same archive as case-sensitive hosts.
    const key = path.toLowerCase();
    if (paths.has(key)) fail(`${at}.path`, `is a duplicate package path: ${path}`);
    paths.add(key);
    const size = integer(f.size, `${at}.size`, 0, MAX_UNPACKED_BYTES);
    total += size;
    if (total > MAX_UNPACKED_BYTES) fail("files", "exceed the total unpacked byte limit");
    if (typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256)) fail(`${at}.sha256`, "must be a lowercase SHA-256 digest");
    return { path, size, sha256: f.sha256, executable: boolean(f.executable, `${at}.executable`) };
  });
  for (const path of paths) {
    const parts = path.split("/");
    while (parts.length > 1) {
      parts.pop();
      if (paths.has(parts.join("/"))) fail("files", `have a file/directory collision: ${path}`);
    }
  }
  if (!files.some((f) => f.path === "space.yaml" && !f.executable)) fail("files", "need a non-executable space.yaml");
  return { format: PACKAGE_FORMAT, target: { os, arch }, sourceIncluded, files };
}

export function assertTarget(target: PackageTarget, host: { os: string; arch: string }): void {
  if (target.os !== "any" && (target.os !== host.os || target.arch !== host.arch)) throw new Error(`package targets ${target.os}/${target.arch}, host is ${host.os}/${host.arch}`);
}

const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** A lowercase UUID v4: a Space's id, a package operation's id. */
export function uuidV4(raw: unknown, path: string): string {
  return typeof raw === "string" && UUID_V4.test(raw) ? raw : fail(path, "must be a lowercase UUID v4");
}

declare const spaceIdBrand: unique symbol;
/**
 * A Space's identity (docs/app-packages.md): a lowercase UUID v4 that only `spaceId` makes, so a peer
 * name, a connection id or an operation id cannot stand in for one, nor an app name swap places with it.
 */
export type SpaceId = string & { readonly [spaceIdBrand]: true };
export const spaceId: Decoder<SpaceId> = (raw, path) => uuidV4(raw, path) as SpaceId;

/** An installed app's name, as installation keys and app directories use it. */
export function appId(raw: unknown, path = "appId"): string {
  if (typeof raw !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw) || raw === "." || raw === "..") fail(path, "must be a lowercase app name of at most 64 characters");
  return raw;
}

/** Installation identity is independent of peer aliases, hostnames, public URLs and ports. */
export function installationKey(space: SpaceId, app: string): string {
  return `${space}/${appId(app)}`;
}
