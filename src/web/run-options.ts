/**
 * The options a run is started with that Orders and Develop share, and their names in the panel's
 * dictionaries: the effort levels and the permission modes' short labels. Without React.
 */
import type { Key } from "./messages.ts";
import type { Permission } from "./orders-rules.ts";

/** The effort levels a run can ask for, lowest first. */
export { EFFORTS } from "./orders-rules.ts";

/** An effort's name; an effort the panel does not know has none (callers fall back to the default's). */
export const EFFORT_KEY: Record<string, Key> = { low: "orders.effort.low", medium: "orders.effort.medium", high: "orders.effort.high", xhigh: "orders.effort.xhigh", max: "orders.effort.max" };

/** A permission mode's short label, as a pill or a fact shows it ("Ask", "Edit", "Full"). */
export const PERM_KEY: Record<Permission, Key> = { ask: "orders.perm.ask", edit: "orders.perm.edit", full: "orders.perm.full" };
