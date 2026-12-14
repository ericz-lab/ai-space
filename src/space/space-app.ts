/**
 * The app name ai-space itself acts under: the caller the bus records for the operator's own calls,
 * the app of its own notifications, model calls, backups (`space.db`) and logs, and the app of its
 * built-in agents (`space/<agent>`, agents/builtin.ts). Reserved: no app may take it. It is stored in
 * rows on every Space and shown in API responses, so it never changes.
 *
 * A leaf with no imports: modules the panel bundles (storage/backup/tasks.ts through the command box)
 * read it too, so it stays browser-safe (scripts/boundaries.ts rule 3).
 */
export const SPACE_APP = "space";
