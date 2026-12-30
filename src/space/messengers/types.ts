/**
 * Messengers (docs/messengers.md): what a chat platform has to do for the service, and what the API answers, shared
 * with the page and the `space` command. Pure types and constants, no Bun or Node import.
 */

export const PLATFORMS = ["feishu"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** `off`: nothing set; `refused`: the platform does not take the app's id and secret; `offline`: tried again by itself. */
export type ConnectionState = "off" | "connecting" | "ready" | "refused" | "offline";
export type Connection = { state: ConnectionState; problem?: string };

/** One message as the platform tells it. Nothing in it is trusted beyond who sent it, which the platform vouches for. */
export type Incoming = {
  /** The platform's id of the message, the same when it is sent again. */
  id: string;
  /** The sender, by the platform's id for this app, and the organization they are in. */
  user: string;
  tenant: string;
  /** In a chat of the sender and the bot alone. */
  direct: boolean;
  /** A person's, not another bot's. */
  person: boolean;
  /** Null: something other than text. */
  text: string | null;
};

/** A send that failed for now: worth another try later. `unsure`: the platform may have the message all the same. */
export class SendLater extends Error {
  constructor(message: string, readonly unsure: boolean) {
    super(message);
  }
}

/** A chat platform: everything that differs between Feishu and the next one is behind this. */
export interface Messenger {
  readonly platform: Platform;
  /** The longest text one message takes. */
  readonly maxText: number;
  /** How long the platform knows a `key` again: past that, the same key could send a second message. */
  readonly onceMs: number;
  connection(): Connection;
  /**
   * Connects, and stays connected. `onMessage` returns once the message is kept and only then is it acknowledged; when it
   * throws, the platform sends the message again.
   */
  start(on: { message: (m: Incoming) => void; changed: () => void }): void;
  stop(): void;
  /** Sends Markdown to a person. `key` names the message: the same key again sends nothing twice. Throws when it cannot: `SendLater` when it may work later. */
  send(user: string, markdown: string, key: string): Promise<void>;
}

/** Why a message was not listened to: only counted, never answered. */
export const IGNORED = ["stranger", "group", "bot"] as const;
export type Ignored = (typeof IGNORED)[number];

export type PersonView = {
  name: string;
  agent: string;
  /** May answer an agent's request to run or change something, this once. */
  approve: boolean;
  /** The panel's address of the conversation they are in. */
  conversation?: string;
  createdAt: string;
  lastAt?: string;
};

export type MessengerView = {
  platform: Platform;
  connection: Connection;
  /** The app's public id, null until one is set. */
  appId: string | null;
  /** Set outside this Space's `.env`, so it cannot be changed here. */
  fixed: boolean;
  people: PersonView[];
  /** Codes waiting to be sent to the bot, by the name they bind; not the codes. */
  waiting: { name: string; expiresAt: string }[];
  ignored: { reason: Ignored; count: number; lastAt: string }[];
};

export type MessengersView = { messengers: MessengerView[]; agents: { id: string; title: string }[]; here: boolean };
