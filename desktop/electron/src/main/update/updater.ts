/**
 * The client's own update (docs/electron-desktop.md#updates): looks at the latest release, fetches what
 * this client takes, has it checked and made ready beside the client, and hands over when the client
 * quits. It never restarts the client by itself and asks nothing of the person: what goes wrong is a
 * line of the log and a word in About. The systems' parts are the `Installer`'s; no Electron here.
 */
import { rm } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Back, filesFor, isPlainVersion, placeOf, type Source, type UpdateFile, verdict } from "../../core/update.ts";
import { newerVersion } from "../../../../../src/space/version-compare.ts";
import type { UpdateProblem, UpdateState } from "../../shared/update.ts";
import { downloadFile, type Fetch, latestRelease } from "./download.ts";
import { NotOurs, UpdateError } from "./errors.ts";
import { discard, type HandOver, type Installer, needRoom, type Staged, waiting } from "./installer.ts";
import type { Records } from "./record.ts";

export type UpdaterOptions = {
  version: string;
  platform: string;
  arch: string;
  installer: Installer;
  records: Records;
  sources: Source[];
  fetch: Fetch;
  /** Downloads by itself. */
  auto: () => boolean;
  onChange: () => void;
  log: (line: string) => void;
};

/** What another try may well get past. */
const PASSING: ReadonlySet<UpdateProblem> = new Set(["offline", "answer", "size", "room", "disk"]);
const problem = (e: UpdateError): UpdateState => ({ kind: "problem", why: e.why, ...(e.message ? { detail: e.message.slice(0, 300) } : {}) });

export class Updater {
  private now: UpdateState = { kind: "idle" };
  private staged: Staged | null = null;
  private busy: Promise<void> | null = null;
  private leaving = false;
  /** A version that was fetched and turned down, and what was said of it: not fetched again by itself. */
  private refused: { version: string; state: UpdateState } | null = null;

  constructor(private readonly o: UpdaterOptions) {}

  /** While something newer waits it is what counts, whatever the last look came to. */
  get state(): UpdateState {
    return this.staged ? { kind: "ready", version: this.staged.version } : this.now;
  }

  get ready(): string | null {
    return this.staged?.version ?? null;
  }

  private set(s: UpdateState): void {
    this.now = s;
    this.o.onChange();
  }

  /** The client came up: a hand-over that waited for it is over, and the version before goes. */
  async cameUp(): Promise<void> {
    const r = this.o.records.get();
    if (!r.pending) return;
    this.o.records.sayUp();
    this.o.records.put({});
    this.o.log(`update: ${r.pending.from} is now ${this.o.version}`);
    if (r.pending.previous) await discard(r.pending.previous);
  }

  /**
   * What was made ready before the client last quit is taken up again; what is left over goes. Not while
   * a hand-over waits for this client to come up: the version before is there, and may be needed.
   */
  async resume(): Promise<void> {
    const { installer, version } = this.o;
    const copy = await installer.copy();
    if (placeOf(copy) || this.o.records.get().pending) return;
    const failed = this.o.records.get().failed?.version;
    const versions = await waiting(installer.stage);
    for (const v of versions) {
      if (!this.staged && newerVersion(v, version) && v !== failed) this.staged = await installer.found(v);
      if (this.staged?.version !== v) await discard(join(installer.stage, v));
    }
    for (const n of ["download", "failed", "previous"]) await discard(join(installer.stage, n));
    if (!this.staged) await discard(installer.stage);
    else this.o.onChange();
  }

  /** One look, and the download when it is wanted; a second call while one is going waits for the first. `asked`: by the person. */
  check(asked: { again?: boolean; download?: boolean } = {}): Promise<void> {
    return (this.busy ??= this.look(asked).finally(() => (this.busy = null)));
  }

  private async look(asked: { again?: boolean; download?: boolean }): Promise<void> {
    const { installer, version, records } = this.o;
    const copy = await installer.copy();
    const place = placeOf(copy);
    if (place && "off" in place) return this.set({ kind: "off", why: place.off });
    if (this.now.kind !== "manual" && this.now.kind !== "available") this.set({ kind: "checking" });
    try {
      const { release, source } = await latestRelease(this.o.fetch, this.o.sources);
      const files = filesFor(copy.platform, this.o.arch, copy.appImage);
      const link = release.files.find((f) => f.stable === files.download);
      const url = `${source.files(release.version)}/${link?.name ?? ""}`;
      const v = verdict(release, { version: this.staged?.version ?? version, place, own: files.own, signed: place ? false : await installer.signed() });
      if (v.kind === "current") return this.set({ kind: "current" });
      if (v.kind === "manual") return this.set(link ? { kind: "manual", version: release.version, why: v.why, url } : { kind: "current" });
      const failed = records.get().failed;
      if (failed?.version === release.version && !asked.again) return this.set({ kind: "failed", ...failed });
      if (!this.o.auto() && !asked.download) return this.set({ kind: "available", version: release.version });
      if (this.refused?.version === release.version && !asked.again) return this.set(this.refused.state);
      try {
        await this.take(release.version, v.file, `${source.files(release.version)}/${v.file.name}`);
      } catch (e) {
        // A connection that broke may hold next time; what came whole and was turned down would be again.
        if (e instanceof UpdateError && !PASSING.has(e.why)) this.refused = { version: release.version, state: problem(e) };
        if (!(e instanceof NotOurs)) throw e;
        this.o.log(`update: ${release.version} is not put in place of this client: ${e.message}`);
        this.refused = { version: release.version, state: { kind: "manual", version: release.version, why: e.why, url } };
        this.set(this.refused.state);
      }
    } catch (e) {
      const p = e instanceof UpdateError ? e : new UpdateError("answer", e instanceof Error ? e.message : String(e));
      this.o.log(`update: ${p.why}: ${p.message}`);
      this.set(problem(p));
    }
  }

  private async take(version: string, file: UpdateFile, url: string): Promise<void> {
    const { installer } = this.o;
    try {
      mkdirSync(installer.stage, { recursive: true });
    } catch (e) {
      throw new UpdateError("disk", (e as Error).message);
    }
    const to = join(installer.stage, "download");
    await needRoom(installer.stage, file.size * installer.room);
    this.set({ kind: "downloading", version, percent: 0 });
    let staged: Staged;
    try {
      await downloadFile(this.o.fetch, url, file, to, (percent) => this.set({ kind: "downloading", version, percent }));
      this.set({ kind: "preparing", version });
      staged = await installer.prepare(to, version);
    } catch (e) {
      // Nothing is left beside the app when nothing waits there.
      if (!this.staged) await discard(installer.stage);
      throw e;
    } finally {
      await rm(to, { force: true }).catch(() => {});
    }
    const old = this.staged;
    this.staged = staged;
    if (old) await discard(join(installer.stage, old.version));
    this.o.log(`update: ${version} is ready`);
    this.set({ kind: "idle" });
  }

  /**
   * The client is quitting: what waits is put in its place once it is gone, and started when
   * `restart`. Everything here is done at once. False when nothing waits.
   */
  handOver(o: HandOver & { back?: Back }): boolean {
    if (!this.staged || this.leaving || !isPlainVersion(this.o.version)) return false;
    this.leaving = true;
    const { installer, records } = this.o;
    try {
      installer.handOver(this.staged, records, o);
      records.put({ pending: { ...installer.pending(this.o.version, this.staged), ...(o.back ? { back: o.back } : {}) } });
      this.o.log(`update: handing over to ${this.staged.version}`);
      return true;
    } catch (e) {
      this.o.log(`update: could not hand over: ${(e as Error).message}`);
      return false;
    }
  }
}
