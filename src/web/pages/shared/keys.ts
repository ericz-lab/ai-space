/**
 * Space or Enter on a control the keyboard reached is that control's: a view's own shortcut (the next
 * slide, play) must not take it. A button focused by a click leaves the shortcut working.
 */
export function pressesControl(e: { key: string; target: unknown }): boolean {
  if (e.key !== " " && e.key !== "Enter") return false;
  const el = (e.target as Element | null)?.closest?.(e.key === "Enter" ? "button, summary, a[href], [role=button]" : "button, summary, [role=button]");
  return !!el?.matches(":focus-visible");
}
