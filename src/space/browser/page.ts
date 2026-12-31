import type { Fields } from "../decode.ts";

/** The browser a task's page is in: ego lite, or the desktop client's own (docs/browser.md#in-the-client). */
export type Where = "ego" | "client";

/** One task's page, whichever browser it is in. The operations are those of bridge.ts and the client's page.ts. */
export type Page = {
  call(op: string, m?: Fields): Promise<Fields>;
  cdp(method: string, params?: Fields): Promise<Fields>;
  /** Shows at the page itself who has it, where the browser can. */
  control?(who: "agent" | "person", reason: string): void;
  close(): Promise<void>;
};

/** What a page says by itself: a picture, a move, a person's press on Take over or Give back. */
export type PageEvents = { event: (e: Fields) => void; close: () => void };
