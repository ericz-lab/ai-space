import { useEffect, useMemo, useState } from "react";
import { copyText } from "./copy-text.ts";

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
