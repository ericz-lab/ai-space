import { useEffect, useMemo, useState } from "react";

/**
 * Copies text: the clipboard API where the page may use it (https, localhost), else a hidden
 * textarea and `execCommand`, which also works on a plain-http LAN address, where
 * `navigator.clipboard` is missing.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back below */
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none";
  const active = document.activeElement as HTMLElement | null;
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  active?.focus?.();
  return ok;
}

/**
 * The timed part of `useCopied`, without React: `copy(text)` copies, and on success calls `set(text)`,
 * then `set(null)` after `ms` milliseconds; a newer copy restarts the clock, `stop` drops it.
 */
export function copiedClock(set: (copied: string | null) => void, ms: number, write: (text: string) => Promise<boolean> = copyText) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    async copy(text: string): Promise<boolean> {
      const ok = await write(text);
      if (ok) {
        clearTimeout(timer);
        set(text);
        timer = setTimeout(() => set(null), ms);
      }
      return ok;
    },
    stop: () => clearTimeout(timer),
  };
}

/**
 * A copy button's "copied" moment: `copied` is the text last copied for `ms` milliseconds, else null.
 * A button with one text tests `copied !== null`; a list of lines compares it with its own line.
 */
export function useCopied(ms: number): { copied: string | null; copy: (text: string) => Promise<boolean> } {
  const [copied, setCopied] = useState<string | null>(null);
  const clock = useMemo(() => copiedClock(setCopied, ms), [ms]);
  useEffect(() => clock.stop, [clock]);
  return { copied, copy: clock.copy };
}
