/**
 * What the capsule shows, as the main process tells its page (capsule-listening.html of the
 * design; the other capsule boards were removed: after release the capsule goes away and the thing
 * shows up as a card on Home). The main process owns the state; the page draws it and sends back
 * what the person did.
 */
export type CapsulePhase =
  /** Not shown. */
  | "hidden"
  /** The microphone is on: level bars, the words so far, "松开就去做 · Esc 取消". */
  | "listening"
  /** A single-line box: Enter sends, Esc closes (a tap of the key, no speech, or "点这里打字"). */
  | "typing"
  /** 说完先给我看一眼再做: the words, editable, with 确认 / 取消. */
  | "review"
  /** Briefly, while the thing is created. */
  | "sending"
  /** Something went wrong; the words are kept (copy, try again). */
  | "error";

/** Why the capsule types instead of listening, said in its placeholder. */
export type TypingReason = "tap" | "asked" | "no-speech" | "mic-denied" | "mic-missing" | "space-offline";

export type CapsuleError =
  | "send-failed"
  | "unsupported"
  | "signin"
  | "offline"
  | "not-heard"
  | "speech-failed"
  | "speech-unavailable";

export type CapsuleView = {
  phase: CapsulePhase;
  /** What was heard (committed) or typed. */
  text: string;
  /** listening: the draft that may still change, shown muted after `text`. */
  tentative: string;
  /** The key the hints name ("⌥ Space"). */
  key: string;
  /** hold or toggle: the hint says 松开 or 再按一下. */
  pressMode: "hold" | "toggle";
  /** listening: the provider is loading its model (a first session can take a few seconds). */
  loading?: boolean;
  typingReason?: TypingReason;
  error?: CapsuleError;
  /** error: the Space's own words, when it said something. */
  detail?: string;
  /** A follow-up: the thing's title (the order goes into that thing). */
  followUp?: string;
  /** 试一下 in Settings: nothing is sent. */
  trying?: boolean;
  /** listening: the audio comes from elsewhere (a developer's WAV, a screenshot): the page opens no microphone. */
  micOff?: boolean;
  /** listening: which microphone to open ("" = the system default). */
  microphone?: string;
  /** The language the capsule speaks (set by the main process as it sends the view). */
  lang?: "zh" | "en";
  /** A counter: the page starts the microphone when it changes while listening. */
  session: number;
};

export const HIDDEN_VIEW: CapsuleView = { phase: "hidden", text: "", tentative: "", key: "", pressMode: "hold", session: 0 };

/** What the 试一下 box in Settings shows while a try runs, pushed to the main window. */
export type TryView = { active: boolean; level: number; text: string; tentative: string; done: boolean; error?: CapsuleError };
