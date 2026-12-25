import type { PaneTab } from "./route.ts";

/** A right-pane tab of a code task: its changes, files, terminal or preview. */
export default function CodeTab(_: { tab: Extract<PaneTab, { session: number }> }) {
  return null;
}
