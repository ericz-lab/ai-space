import { array, boolean, decodeValue, object, oneOf, string } from "../../../space/decode.ts";
import { getJson, sendJson } from "../../api.ts";
import { KINDS, type Said } from "../../spoken-edits.ts";
import { LiveVoice, loadVoiceLanguage, voiceLanguage } from "../../voice.ts";
import type { SessionKey } from "../develop-api.ts";
import { type Correcting, type Dictation, dictate } from "./dictation.ts";

/** A dictation with the browser's microphone, and the Space's answers about corrections said in it (docs/develop.md#spoken-corrections). */

const PATH = "/api/voice/corrections";
/** As the Space last said; an earlier one has no such switch, and no model to ask. */
let on = true;
const correcting: Correcting = {
  on: () => on,
  ask: async (text) => decodeValue(await sendJson<unknown>("POST", PATH, { text }), object({ edits: array(object({ kind: oneOf(KINDS), old: string, now: string, said: string })) }), `POST ${PATH}`).edits satisfies Said[],
};

export function beginDictation(at: SessionKey, before: string, lang: Parameters<typeof voiceLanguage>[1]): Dictation {
  void getJson<unknown>(PATH).then((d) => void (on = decodeValue(d, object({ on: boolean }), `GET ${PATH}`).on), () => {});
  return dictate(at, before, (onText, onState, onError, onNote) => new LiveVoice("", onText, onState, onError, voiceLanguage(loadVoiceLanguage(), lang), undefined, onNote), undefined, undefined, correcting);
}

/** The word is in the Space's list from now on, so that the recognizer knows it (docs/speech.md#terms). */
export const addTerm = (term: string): Promise<unknown> => sendJson("POST", "/api/voice/terms", { term });
