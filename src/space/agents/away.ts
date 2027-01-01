import { type Decoder, decodeValue, object, optional, string } from "../decode.ts";

/**
 * An agent of an app on another machine, run on this one (docs/model-machines.md#the-app-there-the-conversation-here):
 * the conversation, its model and its transcript are here, the app stays where it is, and every command of the app
 * runs there (`space app exec`, away-serve.ts). Here it is an agent like any other under the app's name with its
 * machine: `topics@hub/assistant`. No app is called so (manifest.ts allows no `@`), and the name alone says what it
 * is, so what was said stays readable while that machine is off.
 */

const AWAY_RE = /^([a-z0-9][a-z0-9._-]*)@([a-z0-9][a-z0-9._-]*)$/i;

export type AwayApp = { app: string; peer: string };

export const awayName = (at: AwayApp): string => `${at.app}@${at.peer}`;

/** The app and its machine, for the name of one on another machine; undefined for an app of this one. */
export function awayOf(name: string): AwayApp | undefined {
  const m = AWAY_RE.exec(name);
  return m ? { app: m[1]!, peer: m[2]! } : undefined;
}

/** What the app's own machine says of the agent, for its prompt here (`GET /api/peer/agents/:app/:agent/brief`). */
export type AwayBrief = {
  title: string;
  description?: string;
  /** Where its commands run there. */
  dir: string;
  /** What the app tells its agent: its prompt file, its AGENTS.md, its skills, its capabilities. */
  words: string;
};

const brief: Decoder<AwayBrief> = object({ title: string, description: optional(string), dir: string, words: string });
export const readBrief = (raw: unknown): AwayBrief => decodeValue(raw, brief, "the app's brief");

/** What the brief may bring into a prompt. */
export const MAX_WORDS = 60_000;

/** The system prompt of an app's agent that runs on another machine than the app. */
export function awayPrompt(at: AwayApp, b: AwayBrief, here: string): string {
  const exec = `space app exec ${awayName(at)}`;
  return [
    [
      `You are the assistant of the app "${b.title}" (\`${at.app}\`).${b.description ? ` ${b.description}` : ""}`,
      `The app is on another machine, ${at.peer}. You run on ${here}, which has none of its files, data or services.`,
      "The person talks to you about this app: what is in it, how it works. Do what they ask instead of describing how, and say briefly what changed.",
      "Find out yourself what the app's commands and its data can tell; ask only for a decision that is theirs, and before deleting anything they may want back.",
    ].join("\n"),
    [
      "--- Working in the app ---",
      `Run every command of the app on ${at.peer}: \`${exec} -- <command> [argument…]\`. It runs there in ${b.dir} with the installed app's variables (SPACE_APP_DATA_DIR and the rest), so it acts on the person's real data; you get its output and its exit code.`,
      `There is no shell around it: for a pipe or a variable use \`${exec} -- sh -c '…'\`, in single quotes. \`--stdin\` before the \`--\` passes your standard input on, for a long text. A command may take two minutes, with \`--timeout 10m\` up to ten.`,
      `Every path and command in the app's own words below is one on ${at.peer}: read a file with \`${exec} -- cat <path>\`, and never look for it on ${here}. Do not write to the app's database or files by hand while the app offers a way.`,
    ].join("\n"),
    `--- Changing the app's code ---\nNot from here: this conversation runs on ${here}. Say that a conversation with the app that runs on ${at.peer} can do it.`,
    `When there is something to look at, show the app: run \`echo '[[show app:${at.peer}/${at.app}]]'\` here.`,
    b.words ? `=== What the app says to its agent, on ${at.peer} ===\n${b.words.slice(0, MAX_WORDS)}` : "",
  ].filter(Boolean).join("\n\n");
}
