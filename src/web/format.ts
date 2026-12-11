/**
 * Time and number text for the panel, without React: the one place each is written.
 */

/**
 * This browser's IANA zone, or UTC when it gives none (docs/time.md: the person's detected zone).
 * Sent with every shortcut run so relative dates resolve in it, given to a new budget and a new
 * schedule.
 */
export function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
