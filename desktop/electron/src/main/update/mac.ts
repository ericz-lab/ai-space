/**
 * The Mac client's update (docs/electron-desktop.md#updates): the release's `.zip` unpacked beside the
 * app, checked as macOS would (its id, its version, its signature, and for a client signed by a team
 * the client's own requirement, so the person's privacy grants stay), started once unseen, and put in
 * the app's place by native/posix/swap.sh once the client has quit.
 */
import { mkdir, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { type Copy, type Pending, readRequirement, readTeam } from "../../core/update.ts";
import { NotOurs, UpdateError } from "./errors.ts";
import { discard, type HandOver, type Installer, leave, mayWrite, PATIENCE, probe, run, type Staged, stageOf, swapArgs } from "./installer.ts";
import type { Records } from "./record.ts";

export type MacOptions = { packaged: boolean; version: string; /** The running program, `<app>/Contents/MacOS/<name>`. */ program: string; /** native/posix/swap.sh of this client. */ script: string };

export class MacInstaller implements Installer {
  readonly app: string;
  readonly stage: string;
  /** The archive and the app in it, about twice its size. */
  readonly room = 3.5;

  constructor(private readonly o: MacOptions) {
    this.app = resolve(dirname(o.program), "..", "..");
    this.stage = stageOf(this.app);
  }

  async copy(): Promise<Copy> {
    const writable = (await mayWrite(dirname(this.app))) && (await mayWrite(this.app));
    return { packaged: this.o.packaged && this.app.endsWith(".app"), version: this.o.version, platform: "darwin", path: this.app, appImage: false, installed: true, writable };
  }

  private own: Promise<{ id: string; team: string | null; requirement: string | null }> | undefined;
  /** What the client that runs is: its id and how it is signed. */
  private self() {
    return (this.own ??= (async () => {
      const [id, signed, says] = await Promise.all([this.plist(this.app, "CFBundleIdentifier"), run("/usr/bin/codesign", ["-dv", this.app]), run("/usr/bin/codesign", ["-d", "-r-", this.app])]);
      return { id, team: readTeam(signed.out), requirement: readRequirement(says.out) };
    })());
  }

  async team(): Promise<boolean> {
    return (await this.self()).team !== null;
  }

  private async plist(app: string, key: string): Promise<string> {
    const r = await run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", join(app, "Contents", "Info.plist")]);
    return r.code === 0 ? r.out.trim() : "";
  }

  /** The bundle is the same app, of this version, whole, and signed so that it may follow the running one. */
  private async check(app: string, version: string): Promise<void> {
    const self = await this.self();
    const [id, has] = await Promise.all([this.plist(app, "CFBundleIdentifier"), this.plist(app, "CFBundleShortVersionString")]);
    if (!id || id !== self.id) throw new UpdateError("other-app", `its id is ${id || "missing"}`);
    if (has !== version) throw new UpdateError("other-app", `it is version ${has || "?"}, not ${version}`);
    const whole = await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
    if (whole.code !== 0) throw new UpdateError("signature", whole.out.trim().split("\n")[0] ?? "");
    if (!self.team) return;
    const team = readTeam((await run("/usr/bin/codesign", ["-dv", app])).out);
    if (team !== self.team) throw new NotOurs("team", team ? "signed by another team" : "not signed by a team");
    if (!self.requirement) throw new NotOurs("team", "the running client's requirement cannot be read");
    if ((await run("/usr/bin/codesign", ["--verify", `-R=${self.requirement}`, app])).code !== 0) throw new NotOurs("team", "signed with another certificate");
  }

  private async bundleIn(dir: string): Promise<string | null> {
    const apps = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(".app"));
    return apps.length === 1 ? join(dir, apps[0]!) : null;
  }

  async prepare(file: string, version: string): Promise<Staged> {
    const dir = join(this.stage, version);
    await discard(dir);
    try {
      await mkdir(dir, { recursive: true });
      const r = await run("/usr/bin/ditto", ["-x", "-k", file, dir], { timeoutMs: 10 * 60_000 });
      const app = r.code === 0 ? await this.bundleIn(dir) : null;
      if (!app) throw new UpdateError("unpack", r.out.trim().split("\n")[0] || "no app in the archive");
      await this.check(app, version);
      await probe(join(app, "Contents", "MacOS", await this.plist(app, "CFBundleExecutable")), version);
      return { version, path: app };
    } catch (e) {
      await discard(dir);
      throw e;
    }
  }

  async found(version: string): Promise<Staged | null> {
    const app = await this.bundleIn(join(this.stage, version));
    if (!app) return null;
    return this.check(app, version).then(() => ({ version, path: app }), () => null);
  }

  /** Not named `.app`, or macOS would count it among the installed ones. */
  private get before(): string {
    return join(this.stage, "previous");
  }

  pending(from: string, staged: Staged): Pending {
    return { from, to: staged.version, installed: this.app, previous: this.before, starts: 0 };
  }

  handOver(staged: Staged, records: Records, o: HandOver): void {
    this.swap(staged.path, this.before, records, o, PATIENCE);
  }

  undo(p: Pending, records: Records, o: HandOver): void {
    // The one before is started as it always was: it is not waited for.
    this.swap(p.previous, join(this.stage, "failed"), records, o, 0);
  }

  private swap(next: string, previous: string, records: Records, o: HandOver, patience: number): void {
    const launch = !o.restart ? "none" : o.hidden ? "background" : "open";
    leave("/bin/sh", swapArgs({ script: records.begin(this.o.script), pid: o.pid, installed: this.app, next, previous, records, patience, launch, args: o.hidden ? [...o.args, "--hidden"] : o.args }));
  }
}
