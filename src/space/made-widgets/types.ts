import { SPACE_APP } from "../space-app.ts";
import type { WidgetBlock, WidgetViewDef } from "../panel/blocks.ts";
import type { WidgetItem } from "../panel/widgets.ts";

/**
 * Widgets agents make (docs/dashboards.md#made-widgets): an app's `items` payload without an app, kept by the
 * Space. In `GET /api/widgets` one is `space/made-<id>` beside the apps'.
 */

/** What an agent gives: the payload an app's widget source answers (docs/app-spec.md#blocks-a-state-card-instead-of-a-list). */
export type MadePayload = { items?: WidgetItem[]; blocks?: WidgetBlock[]; views?: WidgetViewDef[]; asOf?: string; staleAfter?: number };

/** `size` is an app widget's: columns x rows. */
export type MadeWidget = {
  id: string;
  title: string;
  /** One emoji. */
  icon: string;
  size: string;
  /** The agent that made it, and the conversation it was made in when known. */
  agent: string | null;
  conversationId: string | null;
  createdAt: number;
  updatedAt: number;
};
/** With its content; a ticked check carries `done: true`. */
export type MadeWidgetView = MadeWidget & { payload: MadePayload };

const PREFIX = "made-";
/** The widget's id everywhere widgets are named: `space/made-<id>`. */
export const madeWidgetId = (id: string) => `${SPACE_APP}/${PREFIX}${id}`;
export const madeName = (id: string) => `${PREFIX}${id}`;
/** The id in a widget's name (`made-3f9a…`); null for another widget of the Space (`work`). */
export const madeIdOf = (name: string): string | null => (name.startsWith(PREFIX) ? name.slice(PREFIX.length) : null);
