/** Where the person is with the system's microphone switch, without Electron: refused, sent to it, back from it. */
import type { ClientMic } from "../../../../src/web/mic.ts";

export type MicSwitchDeps = { granted: () => boolean; openPane: () => void; restart: () => void; changed: () => void };

export class MicSwitch {
  /** It was refused in this run: until then nothing is said. */
  private was = false;
  private sent = false;
  private back = false;
  constructor(private readonly d: MicSwitchDeps) {}

  /** `restart`: still refused after the person was at the switch, which macOS may hand to a new process only. */
  get state(): ClientMic {
    if (!this.was || this.d.granted()) return "ok";
    return this.back ? "restart" : "denied";
  }

  refused(): void {
    this.was = true;
    // Asked again without the window having come to the front in between, as with voice in any app.
    this.back = this.sent;
    this.sent = false;
    this.d.changed();
  }

  open(): void {
    this.sent = true;
    this.d.openPane();
  }

  /** The client's window is in front again. */
  returned(): void {
    if (!this.was) return;
    if (this.sent) this.back = true;
    this.sent = false;
    this.d.changed();
  }

  /** Asked by a page: only once the microphone was refused in this run. */
  restart(): void {
    if (this.was) this.d.restart();
  }
}
