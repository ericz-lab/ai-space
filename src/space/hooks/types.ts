/**
 * Webhooks (docs/hooks.md): what the API answers, shared with the page and the `space` command.
 * Pure types and constants, no Bun or Node import.
 */

/** `standard`: Standard Webhooks; `github`: `X-Hub-Signature-256` over the body. */
export const HOOK_FORMS = ["standard", "github"] as const;
export type HookForm = (typeof HOOK_FORMS)[number];

/** `accepted` started an event, `repeated` was one already taken; the others say why a request was refused. */
export const HOOK_OUTCOMES = ["accepted", "repeated", "signature", "time", "size", "rate", "body"] as const;
export type HookOutcome = (typeof HOOK_OUTCOMES)[number];

export type HookView = {
  name: string;
  /** `/hooks/<id>`, on whatever address reaches this Server. */
  path: string;
  /** The event it publishes, `<app>/<event>`. */
  event: string;
  form: HookForm;
  createdAt: string;
  rotatedAt?: string;
  /** The last request it took or refused. */
  last?: { at: string; outcome: HookOutcome };
  /** The tasks its event starts. */
  tasks: HookTask[];
};

/** `acts`: an agent task that may change files or use tools without asking, so text from outside deserves a thought. */
export type HookTask = { id: string; app: string; name: string; enabled: boolean; filtered: boolean; acts: boolean };

export type HookDelivery = {
  id: number;
  at: string;
  outcome: HookOutcome;
  /** The sender's delivery id, as far as it gave one. */
  delivery?: string;
  bytes: number;
  /** The event it became, and how many tasks that started. */
  event?: number;
  tasks?: number;
};
