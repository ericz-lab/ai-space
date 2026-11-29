/**
 * Windows: an elevated window in front (an app run as administrator) keeps the key hook of a normal
 * process from seeing any key (UIPI): holding Right Alt there does nothing, and a release while it
 * has the keyboard never arrives. native/win32/foreground.ps1 reports the window in front; these
 * are the rules for what it says, without Electron (src/main/win/foreground.ts runs it).
 */

export type ForegroundLine = { kind: "self"; elevated: boolean } | { kind: "fg"; pid: number; elevated: boolean | null; exe: string };

export function parseForegroundLine(line: string): ForegroundLine | null {
  const self = /^self ([01])$/.exec(line.trim());
  if (self) return { kind: "self", elevated: self[1] === "1" };
  const fg = /^fg (\d+) ([01?]) (\S+)$/.exec(line.trim());
  if (!fg) return null;
  return { kind: "fg", pid: Number(fg[1]), elevated: fg[2] === "?" ? null : fg[2] === "1", exe: fg[3] === "-" ? "" : fg[3]! };
}

/**
 * What a change of the window in front means for the keys: `blocked` while an elevated window of
 * another process is in front and this client is not elevated itself; `notify` the first time that
 * process comes to the front (once per process, so switching back and forth does not repeat it).
 */
export class ElevationWatch {
  private self = false;
  private told = new Set<number>();
  blocked: { pid: number; exe: string } | null = null;

  feed(l: ForegroundLine, ownPid: number): { changed: boolean; notify: boolean } {
    if (l.kind === "self") {
      this.self = l.elevated;
      return { changed: false, notify: false };
    }
    const was = this.blocked;
    const now = l.elevated === true && !this.self && l.pid !== ownPid ? { pid: l.pid, exe: l.exe } : null;
    this.blocked = now;
    const changed = (was?.pid ?? 0) !== (now?.pid ?? 0);
    const notify = !!now && !this.told.has(now.pid);
    if (now) this.told.add(now.pid);
    return { changed, notify };
  }

  /** This client runs elevated: every window's keys reach it. */
  get elevatedSelf(): boolean {
    return this.self;
  }
}
