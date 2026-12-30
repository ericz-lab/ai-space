import { useSyncExternalStore } from "react";
import type { VoiceNote, VoiceState } from "../../voice.ts";
import type { SessionKey } from "../develop-api.ts";
import { SpokenText } from "./spoken-text.ts";

/**
 * Dictation into a message box (docs/develop.md#voice), one per conversation and kept outside the box: the last
 * words arrive after the person stopped speaking, and by then the box may show another conversation or be gone.
 *
 * Enter means the person has finished speaking. The recording ends, the box waits for the last words, and the
 * whole message goes once. Nothing else sends for a dictation, and once it is over it says nothing more.
 *
 * What the person writes in between is theirs (`spoken-text.ts`): the words heard next join it.
 */

/**
 * How long Enter waits for the last words before it gives up sending by itself. They usually come within a second;
 * a recognizer that rested loads its model first, about 15 s.
 */
export const SEND_WAIT_MS = 30_000;
/** How long after a key the words heard meanwhile are drawn: they do not land inside a word being typed. */
export const TYPING_MS = 1000;

/** What is heard and what came of it; `LiveVoice` with all the words so far, the state and the errors it reports. */
export type Recorder = { start(): Promise<void>; stop(): void; dispose(): void };
export type MakeRecorder = (onText: (text: string) => void, onState: (state: VoiceState) => void, onError: (error: string) => void, onNote: (note: VoiceNote | null) => void) => Recorder;

/** Why a dictation did not end in its words, or in their being sent: the recognizer's error, or `late`: Enter waited long enough. `note`: all the words are in, and it was not the person who ended it, or there were none. */
export type Trouble = { error: string; unsent: boolean } | { late: true } | { note: VoiceNote };

/** The box a dictation belongs to, or what stands in for it while another conversation is shown. */
export type DictationBox = {
  /** All of the box's words: what was typed and what was said. */
  write(text: string): void;
  /** Enter was pressed and the last words are in. */
  send(text: string, alt: boolean): void;
  /** What went wrong; the words stay in the box. */
  tell(trouble: Trouble): void;
};

/** What the box shows of it. */
export type Dictating = { state: Exclude<VoiceState, "idle">; /** Enter was pressed: it goes with the last words. */ sends: boolean; /** What the person should know while it goes on. */ note?: VoiceNote | null };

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
  private words: SpokenText;
  /** The last result, while it is not drawn: there is no box, or the person is writing, `typing` until they pause, `composing` until their input method is done. */
  private said: string | null = null;
  private typing?: ReturnType<typeof setTimeout>;
  private composing = false;
  /** It ended between two boxes, or while the person was writing: said when there is a box, and they pause. */
  private held = false;
  private alt = false;
  private spoke = false;
  private error: string | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private over = false;

  constructor(public at: SessionKey, before: string, record: MakeRecorder, private waitMs = SEND_WAIT_MS, private typingMs = TYPING_MS) {
    this.words = new SpokenText(before);
    this.recorder = record((now) => this.heard(now), (state) => this.turned(state), (error) => (this.error = error), (note) => this.show({ ...this.view, note }));
  }

  get text() {
    return this.words.text;
  }

  private heard(said: string) {
    if (this.over) return;
    this.said = said;
    this.spoke = true;
    // Always joined to what the box shows, so not before there is one.
    if (this.box && !this.typing && !this.composing) this.draw();
  }
  private draw() {
    if (this.said === null) return;
    const was = this.text;
    this.words.hear(this.said);
    this.said = null;
    if (this.text !== was) this.box?.write(this.text);
  }
  /** The person wrote in the box, which now says `text`, the caret behind the change. */
  edit(text: string, caret: number) {
    if (this.over) return;
    this.words.edit(text, caret);
    this.pause();
  }
  /** An input method is at work in the box (Pinyin): writing to it now would break off what it composes. */
  compose(on: boolean) {
    this.composing = on;
    this.pause();
  }
  private pause() {
    clearTimeout(this.typing);
    this.typing = setTimeout(() => {
      this.typing = undefined;
      if (!this.composing) this.settle();
    }, this.typingMs);
  }
  /** What waited for the person to pause: the words, and that it is over. */
  private settle() {
    clearTimeout(this.typing);
    this.typing = undefined;
    this.composing = false;
    if (this.over || !this.box) return;
    this.draw();
    if (this.held) this.turned("idle");
  }
  private turned(state: VoiceState) {
    if (this.over) return;
    if (state !== "idle") return this.show({ ...this.view, state });
    const { box, error } = this, { sends, note } = this.view;
    if (!box || this.typing || this.composing) {
      this.held = true;
      return this.show({ ...this.view, state: "transcribing" });
    }
    this.end();
    if (error !== null) box.tell({ error, unsent: sends });
    else if (sends) {
      box.send(this.text, this.alt);
      // Told behind it: what was typed has gone without a word of what was said, or there was nothing to send.
      if (note?.kind === "silent" || (!this.spoke && !this.text.trim())) box.tell({ note: { kind: "silent" } });
    } else if (note && note.kind !== "link") box.tell({ note });
  }
  private show(view: Dictating) {
    this.view = view;
    changed();
  }
  private end() {
    this.over = true;
    clearTimeout(this.timer);
    clearTimeout(this.typing);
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
    this.settle();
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
    if (!this.box) {
      this.draw();
      box.write(this.text);
    }
    this.box = box;
    this.sendIn = box.send;
    if (this.held && !this.typing && !this.composing) this.turned("idle");
  }
  /** No box for a moment, until the next one is ready: what comes meanwhile waits for it. */
  detach() {
    this.box = null;
    this.settle();
  }
  /** Its conversation is left: the microphone is off, `away` has the words, and a message that waited still goes where it was spoken. */
  leave(away: Omit<DictationBox, "send">) {
    this.box = { ...away, send: (text, alt) => this.sendIn(text, alt) };
    this.settle();
    if (!this.over && this.view.state !== "transcribing") this.recorder.stop();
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
export function dictate(at: SessionKey, before: string, record: MakeRecorder, waitMs?: number, typingMs?: number): Dictation {
  going.get(at)?.drop();
  const d = new Dictation(at, before, record, waitMs, typingMs);
  going.set(at, d);
  changed();
  return d;
}

const listen = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const useDictation = (at: SessionKey): Dictating | null => useSyncExternalStore(listen, () => going.get(at)?.view ?? null, () => null);
