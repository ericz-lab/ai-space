/**
 * Widgets on a phone's Home Screen: an app that has them says so in an attribute of the document, and opens its own
 * page for adding one by a link it takes (docs/dashboards.md#on-a-phones-home-screen). A browser says nothing.
 */
import { useSyncExternalStore } from "react";
import { attributeStore } from "./client-window.ts";

export const WIDGETS_ATTR = "data-client-widgets";
/** The app's page for this widget; `id` as `GET /api/widgets` has it. */
export const widgetLink = (id: string): string => `aispace://widget?id=${encodeURIComponent(id)}`;

const given = attributeStore(WIDGETS_ATTR);
export const useClientWidgets = (): boolean => useSyncExternalStore(given.watch, given.now, () => null) === "1";
