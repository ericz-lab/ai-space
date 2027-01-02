import { useSyncExternalStore } from "react";
import { correct, type Doc, type Mark, type Said, unsure } from "../../spoken-edits.ts";
import { unfilled } from "../../spoken-words.ts";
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
 *
 * "At 3, no, at 4" changes the 3 (`spoken-edits.ts`) as it is said: the box's words are the corrected ones, with a
 * mark for each correction, and hesitations are not written at all (`spoken-words.ts`). Once the person has paused, a
 * model is asked about what is not plain.
 */

/**
 * How long Enter waits for the last words before it gives up sending by itself. They usually come within a second;
 * a recognizer that rested loads its model first, about 15 s.
 */
export const SEND_WAIT_MS = 30_000;
/** How long after a key the words heard meanwhile are drawn: they do not land inside a word being typed. */
export const TYPING_MS = 1000;
/** How long nothing new is heard before the person has paused. While they speak, words come about every second. */
export const PAUSE_MS = 1500;
/** Corrections in what is said; absent, there are none. `ask`: a model, about a text that may hold one. */
export type Correcting = { on: () => boolean; ask: (text: string) => Promise<Said[]> };

/** What is heard and what came of it; `LiveVoice` with all the words so far, the state and the errors it reports. */
export type Recorder = { start(): Promise<void>; stop(): void; dispose(): void };
export type MakeRecorder = (onText: (text: string) => void, onState: (state: VoiceState) => void, onError: (error: string) => void, onNote: (note: VoiceNote | null) => void) => Recorder;

/** Why a dictation did not end in its words, or in their being sent: the recognizer's error, or `late`: Enter waited long enough. `note`: all the words are in, and it was not the person who ended it, or there were none. */
export type Trouble = { error: string; unsent: boolean } | { late: true } | { note: VoiceNote };

/** The box a dictation belongs to, or what stands in for it while another conversation is shown. */
export type DictationBox = {
  /** All of the box's words: what was typed and what was said. */
  write(text: string, marks: Mark[]): void;
  /** Corrections a model found once it was over. */
  mend?(said: Said[]): void;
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
  /** What the box shows: the words, with the corrections said in them made. */
  private doc: Doc;
  /** The marks in the part that is the person's. */
  private kept: Mark[] = [];
  /** What a model named, and the words it was asked about last: a stop more is no new question. */
  private named: Said[] = [];
  private asked = "";
  /** How long the words were at the last pause: those behind may still change. */
  private looked = 0;
  private quiet?: ReturnType<typeof setTimeout>;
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

  constructor(public at: SessionKey, before: string, record: MakeRecorder, private waitMs = SEND_WAIT_MS, private typingMs = TYPING_MS, private correcting?: Correcting, private pauseMs = PAUSE_MS) {
    this.words = new SpokenText(before);
    this.doc = { text: before, marks: [] };
    this.recorder = record((now) => this.heard(now), (state) => this.turned(state), (error) => (this.error = error), (note) => this.show({ ...this.view, note }));
  }

  get text() {
    return this.doc.text;
  }

  private heard(said: string) {
    if (this.over) return;
    this.said = this.correcting?.on() ? unfilled(said) : said;
    this.spoke = true;
    // Always joined to what the box shows, so not before there is one.
    if (this.box && !this.typing && !this.composing) this.draw();
    if (!this.correcting) return;
    clearTimeout(this.quiet);
    this.quiet = setTimeout(() => this.look(), this.pauseMs);
  }
  private draw() {
    if (this.said !== null) {
      this.words.hear(this.said);
      this.said = null;
    }
    const was = this.doc;
    const text = this.words.text;
    this.doc = { text, marks: this.kept };
    if (this.correcting?.on()) this.doc = correct(this.doc, this.words.settled, this.named, this.looked < text.length);
    if (this.doc.text !== was.text || JSON.stringify(this.doc.marks) !== JSON.stringify(was.marks)) this.box?.write(this.doc.text, this.doc.marks);
  }
  /** The person paused, or is done: the words until now are over, and a model is asked about them. */
  private look() {
    clearTimeout(this.quiet);
    if (this.over || !this.box || this.typing || this.composing || !this.correcting?.on()) return;
    if (this.said !== null) this.draw();
    this.looked = this.words.text.length;
    this.draw();
    this.ask();
  }
  /** A model is asked about what may be a correction and is not plain. It can answer after the end: the box is told then. */
  private ask() {
    const text = this.doc.text;
    // Gone with Enter, there is nothing to correct any more.
    const words = text.replace(/[^\p{L}\p{N}]/gu, "");
    if (this.view.sends || words === this.asked || !this.correcting || !unsure(this.doc, this.words.settled)) return;
    this.asked = words;
    void this.correcting.ask(text.slice(this.words.settled ? Math.max(0, this.words.settled - 200) : 0)).then((said) => {
      if (!said.length) return;
      this.named = [...this.named, ...said];
      if (this.over) this.box?.mend?.(said);
      else if (this.box && !this.typing && !this.composing) this.draw();
    }, () => {});
  }
  /** The person wrote in the box, which now says `text`, the caret behind the change. */
  edit(text: string, caret: number, marks: Mark[] = []) {
    if (this.over) return;
    if (text === this.words.text) {
      if (marks.length) this.words.keep();
    } else this.words.edit(text, caret);
    this.kept = marks;
    this.doc = { text, marks };
    this.looked = Math.max(this.looked, this.words.settled);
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
    else if (this.spoke) this.look();
  }
  private turned(state: VoiceState) {
    if (this.over) return;
    if (state !== "idle") return this.show({ ...this.view, state });
    const { box, error } = this, { sends, note } = this.view;
    if (!box || this.typing || this.composing) {
      this.held = true;
      return this.show({ ...this.view, state: "transcribing" });
    }
    if (this.spoke) this.look();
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
    clearTimeout(this.quiet);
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
      box.write(this.doc.text, this.doc.marks);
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
  leave(away: Omit<DictationBox, "send" | "mend">) {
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
export function dictate(at: SessionKey, before: string, record: MakeRecorder, waitMs?: number, typingMs?: number, correcting?: Correcting, pauseMs?: number): Dictation {
  going.get(at)?.drop();
  const d = new Dictation(at, before, record, waitMs, typingMs, correcting, pauseMs);
  going.set(at, d);
  changed();
  return d;
}

const listen = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const useDictation = (at: SessionKey): Dictating | null => useSyncExternalStore(listen, () => going.get(at)?.view ?? null, () => null);
