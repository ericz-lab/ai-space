import { lstat, mkdir, open, rm, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isFields } from "../decode.ts";
import { executableAgrees, renameToAbsent } from "../host-fs.ts";
import { SPACE_APP } from "../space-app.ts";
import type { Workspace } from "../workspace.ts";
import { assertTarget, installationKey } from "./contract.ts";
import { parsePackageIndex } from "./contract.ts";
import { assertPackageCompatibility, parsePackageManifest } from "./manifest.ts";
import type { RuntimeApp } from "./runtime.ts";
import { inspectPackage, sha256 } from "./pack.ts";
import { PackageStore, type InstallOperation } from "./store.ts";

const RECEIPT = ".space-install.json";
export type InstallOptions = {
  id?: string;
  trustedKeys?: string[];
  /** Explicit trust decision for a local unsigned artifact, not implied by upload permission. */
  allowUnsigned?: boolean;
};

/** File installation only. No scripts, services or tasks start until a runtime activates the app. */
export class PackageInstaller {
  private closing = false;
  private readonly pending = new Set<Promise<InstallOperation>>();
  constructor(readonly ws: Workspace, readonly store: PackageStore, readonly host = { os: process.platform as string, arch: process.arch as string, bun: Bun.version }) {}

  install(bytes: Uint8Array, options: InstallOptions = {}): Promise<InstallOperation> {
    if (this.closing) return Promise.reject(new Error("package installer is shutting down"));
    if (this.pending.size >= 2) return Promise.reject(new Error("package installer is busy; query existing operations before retrying"));
    const promise = this.performInstall(bytes, options);
    this.pending.add(promise);
    void promise.then(() => this.pending.delete(promise), () => this.pending.delete(promise));
    return promise;
  }

  /** Installs in progress. */
  get busy(): number {
    return this.pending.size;
  }

  async drain(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(this.pending);
  }

  async load(app: string): Promise<RuntimeApp> {
    const operation = this.store.installed(app);
    if (!operation) throw new Error(`no installed package: ${app}`);
    return this.readInstalled(operation);
  }

  /** The key that signed an installed app's package, from its receipt alone; undefined for one built or installed unsigned. */
  async publisherOf(app: string): Promise<string | undefined> {
    const receipt: unknown = await Bun.file(join(this.ws.apps, app, RECEIPT)).json().catch(() => undefined);
    return isFields(receipt) ? publisherKey(receipt.publisher) : undefined;
  }

  async readInstalled(operation: InstallOperation, dir = join(this.ws.apps, operation.app)): Promise<RuntimeApp> {
    if (!(await lstat(dir)).isDirectory()) throw new Error("installed app must be a real directory");
    const receiptPath = join(dir, RECEIPT);
    const stat = await lstat(receiptPath);
    if (!stat.isFile() || stat.size > 32 * 1024 ** 2) throw new Error("invalid installation receipt");
    const receipt = await Bun.file(receiptPath).json() as { id?: string; digest?: string; index?: unknown; publisher?: unknown };
    if (receipt.id !== operation.id || receipt.digest !== operation.digest) throw new Error("installation receipt does not match the journal");
    const index = parsePackageIndex(receipt.index);
    for (const f of index.files) {
      const pieces = f.path.split("/");
      for (let i = 1; i < pieces.length; i++) if (!(await lstat(join(dir, ...pieces.slice(0, i)))).isDirectory()) throw new Error("installed path has an unsafe ancestor");
      const file = join(dir, f.path);
      const s = await lstat(file);
      if (!s.isFile() || s.size !== f.size || !executableAgrees(s.mode, f.executable) || sha256(new Uint8Array(await Bun.file(file).arrayBuffer())) !== f.sha256) throw new Error(`installed file failed recovery validation: ${f.path}`);
    }
    const manifest = parsePackageManifest(await Bun.file(join(dir, "space.yaml")).text());
    if (manifest.app !== operation.app || manifest.version !== operation.version) throw new Error("installed manifest does not match the journal");
    assertTarget(index.target, this.host);
    assertPackageCompatibility(manifest, this.host.bun);
    // The key a verified signature named at install (an older receipt has none: the package counts as unsigned).
    const publisher = publisherKey(receipt.publisher);
    return { dir, index, manifest: { ...manifest, dir }, ...(publisher ? { publisher } : {}) };
  }

  private async performInstall(bytes: Uint8Array, options: InstallOptions): Promise<InstallOperation> {
    const inspected = await inspectPackage(bytes, options.trustedKeys);
    if (inspected.signature.status !== "verified" && !(inspected.signature.status === "unsigned" && options.allowUnsigned)) throw new Error("installation requires a trusted signature or an explicit unsigned local-package decision");
    assertTarget(inspected.index.target, this.host);
    assertPackageCompatibility(inspected.manifest, this.host.bun);
    const app = inspected.manifest.app;
    if (app === SPACE_APP) throw new Error(`the app name ${SPACE_APP} is reserved`);
    installationKey(this.store.spaceId, app);
    if (inspected.files.has(RECEIPT)) throw new Error(`${RECEIPT} is reserved for the installer`);
    await realDirectory(this.ws.apps);
    await realDirectory(this.ws.run);
    const root = join(this.ws.run, "packages");
    await realDirectory(root);
    const disk = await statfs(this.ws.apps);
    const needed = [...inspected.files.values()].reduce((n, f) => n + f.bytes.length, 0) + 1024 * 1024;
    if (disk.bavail * disk.bsize < needed) throw new Error("insufficient free space for package installation");
    const { operation, fresh } = this.store.reserve(options.id ?? crypto.randomUUID(), app, inspected.manifest.version, sha256(bytes));
    if (!fresh) return operation;
    const stage = join(root, operation.id);
    const destination = join(this.ws.apps, app);
    let published = false;
    let ownsStage = false;
    try {
      if (await exists(destination)) throw new Error(`${app} already has an app directory; explicit migration is required`);
      await mkdir(stage, { mode: 0o700 });
      ownsStage = true;
      for (const f of inspected.files.values()) {
        const path = join(stage, f.path);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const handle = await open(path, "wx", f.executable ? 0o755 : 0o644);
        try { await handle.writeFile(f.bytes); await handle.sync(); } finally { await handle.close(); }
      }
      // The receipt commits the exact operation and archive hash, and the publisher key of a verified signature
      // (docs/cross-machine.md#apps-that-find-themselves); it is not an app-owned file.
      const publisher = inspected.signature.status === "verified" ? { publisher: inspected.signature.keyId } : {};
      const receipt = await open(join(stage, RECEIPT), "wx", 0o600);
      try { await receipt.writeFile(JSON.stringify({ id: operation.id, digest: operation.digest, index: inspected.index, ...publisher })); await receipt.sync(); } finally { await receipt.close(); }
      // The destination is reserved atomically, so the rename never replaces another existing tree.
      await renameToAbsent(stage, destination);
      published = true;
      return this.store.finish(operation.id, "installed");
    } catch (e) {
      // A published tree can be recovered from its receipt after restart; do not erase it on a DB error.
      if (published) throw e;
      if (ownsStage) await rm(stage, { recursive: true, force: true });
      return this.store.finish(operation.id, "failed", (e as Error).message);
    }
  }

  /** Run once at service startup, before accepting new install calls. Never runs package code. */
  async recover(): Promise<InstallOperation[]> {
    const recovered: InstallOperation[] = [];
    for (const operation of this.store.installing()) {
      try {
        await this.readInstalled(operation);
        recovered.push(this.store.finish(operation.id, "installed"));
      } catch (e) {
        recovered.push(this.store.finish(operation.id, "failed", (e as Error).message));
      }
      // Only the private staging directory owned by this journal operation is removed.
      const stage = join(this.ws.run, "packages", operation.id);
      const parent = await lstat(dirname(stage)).catch(() => undefined);
      if (parent?.isDirectory()) await rm(stage, { recursive: true, force: true });
    }
    return recovered;
  }
}

const publisherKey = (raw: unknown): string | undefined => (typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw) ? raw : undefined);

async function realDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new Error(`expected a real directory: ${path}`);
}
async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (e) { if ((e as { code?: string }).code === "ENOENT") return false; throw e; }
}
