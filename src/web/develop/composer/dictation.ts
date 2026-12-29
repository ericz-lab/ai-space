import { useSyncExternalStore } from "react";
import type { VoiceState } from "../../voice.ts";
import type { SessionKey } from "../develop-api.ts";

/**
 * Dictation into a message box (docs/develop.md#voice), one per conversation and kept outside the box: the last
 * words arrive after the person stopped speaking, and by then the box may show another conversation or be gone.
 *
 * Enter means the person has finished speaking. The recording ends, the box waits for the last words, and the
 * whole message goes once. Nothing else sends or writes for a dictation: until it is over its words are its own,
 * and once it is over it says nothing more.
 */

/**
 * How long Enter waits for the last words before it gives up sending by itself. They usually come within a second;
 * a recognizer that rested loads its model first, about 15 s.
 */
export const SEND_WAIT_MS = 30_000;

/** What is heard and what came of it; `LiveVoice` with the words, the state and the errors it reports. */
export type Recorder = { start(): Promise<void>; stop(): void; dispose(): void };
export type MakeRecorder = (before: string, onText: (text: string) => void, onState: (state: VoiceState) => void, onError: (error: string) => void) => Recorder;

/** Why a dictation did not end in its words, or in their being sent: the recognizer's error, or `late`: Enter waited long enough. */
export type Trouble = { error: string; unsent: boolean } | { late: true };

/** The box a dictation belongs to, or what stands in for it while another conversation is shown. */
export type DictationBox = {
  /** All of the box's words: what was typed before, then what was said. */
  write(text: string): void;
  /** Enter was pressed and the last words are in. */
  send(text: string, alt: boolean): void;
  /** What went wrong; the words stay in the box. */
  tell(trouble: Trouble): void;
};

/** What the box shows of it. */
export type Dictating = { state: Exclude<VoiceState, "idle">; /** Enter was pressed: it goes with the last words. */ sends: boolean };

const going = new Map<SessionKey, Dictation>();
const listeners = new Set<() => void>();
const changed = () => {
  for (const l of listeners) l();
};

export class Dictation {
  view: Dictating = { state: "connecting", sends: false };
  private recorder: Recorder;
  private box: DictationBox | null = null;
  /** How the box that had it last sends: a conversation that is left still gets its message. */
  private sendIn: DictationBox["send"] = () => {};
  /** It ended between two boxes: the next one hears of it. */
  private held = false;
  private alt = false;
  private error: string | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private over = false;

  constructor(public at: SessionKey, public text: string, record: MakeRecorder, private waitMs = SEND_WAIT_MS) {
    this.recorder = record(text, (now) => this.heard(now), (state) => this.turned(state), (error) => (this.error = error));
  }

  private heard(text: string) {
    if (this.over) return;
    this.text = text;
    this.box?.write(text);
  }
  private turned(state: VoiceState) {
    if (this.over) return;
    if (state !== "idle") return this.show({ ...this.view, state });
    const { box, error } = this, { sends } = this.view;
    if (!box) return void (this.held = true);
    this.end();
    if (error !== null) box.tell({ error, unsent: sends });
    else if (sends) box.send(this.text, this.alt);
  }
  private show(view: Dictating) {
    this.view = view;
    changed();
  }
  private end() {
    this.over = true;
    clearTimeout(this.timer);
    if (going.get(this.at) === this) going.delete(this.at);
    changed();
  }

  start() {
    void this.recorder.start();
  }
  /** The microphone's button: the person has finished speaking, and reads the words before they go. */
  stop() {
    this.recorder.stop();
  }
  /** Enter, or Send: the whole message goes once the last words are in. Again while it waits: nothing. */
  send(alt: boolean) {
    if (this.over || this.view.sends) return;
    this.alt = alt;
    this.timer = setTimeout(() => {
      this.keep();
      this.box?.tell({ late: true });
    }, this.waitMs);
    this.show({ ...this.view, sends: true });
    this.recorder.stop();
  }
  /** Not to be sent by itself after all: the words stay, and those still to come join them. */
  keep() {
    clearTimeout(this.timer);
    if (!this.over && this.view.sends) this.show({ ...this.view, sends: false });
  }
  /** No more words from it, and the microphone is off. */
  drop() {
    if (this.over) return;
    this.end();
    this.recorder.dispose();
  }
  /** The box as it is drawn now. */
  attach(box: DictationBox) {
    const back = !this.box;
    this.box = box;
    this.sendIn = box.send;
    if (back) box.write(this.text);
    if (this.held) this.turned("idle");
  }
  /** No box for a moment, until the next one is ready: what comes meanwhile waits for it. */
  detach() {
    this.box = null;
  }
  /** Its conversation is left: the microphone is off, `away` has the words, and a message that waited still goes where it was spoken. */
  leave(away: Omit<DictationBox, "send">) {
    this.box = { ...away, send: (text, alt) => this.sendIn(text, alt) };
    if (this.held) return this.turned("idle");
    if (this.view.state !== "transcribing") this.recorder.stop();
  }
  /** Its conversation got its own key: the box of that one takes it over. */
  move(to: SessionKey) {
    going.delete(this.at);
    this.at = to;
    this.detach();
    // The next words are not the old conversation's any more.
    this.sendIn = () => {};
    going.set(to, this);
    changed();
  }
}

export const dictationAt = (at: SessionKey) => going.get(at);

/** Begin one for a conversation; it has one at a time. */
export function dictate(at: SessionKey, text: string, record: MakeRecorder, waitMs?: number): Dictation {
  going.get(at)?.drop();
  const d = new Dictation(at, text, record, waitMs);
  going.set(at, d);
  changed();
  return d;
}

const listen = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const useDictation = (at: SessionKey): Dictating | null => useSyncExternalStore(listen, () => going.get(at)?.view ?? null, () => null);
