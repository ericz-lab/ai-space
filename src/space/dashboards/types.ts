/**
 * Dashboards and the rail (docs/unified-shell.md#dashboards), shared with the shell. A dashboard is a
 * page of cards in reading order; it has no process and no source.
 */

/** Four columns on a wide page; a card is `w` columns by `h` rows. */
export const DASHBOARD_COLUMNS = 4;

/**
 * `ref`: `widget:<id>`, `app:<entry id>` (1x1 is its icon, larger is the app itself), `component:<id>`,
 * `conversation:<id>` or `dashboard:<id>` (a link).
 */
export type DashboardItem = { id: string; ref: string; w: number; h: number };
export type DashboardView = { id: string; title: string; items: DashboardItem[]; createdAt: number; updatedAt: number };

/** `GET /api/dashboards`: every dashboard, and the rail's pinned entries (`app:`, `agent:`, `dashboard:`, `builtin:` refs) in order. */
export type DashboardList = { ok: true; dashboards: DashboardView[]; rail: string[] };
