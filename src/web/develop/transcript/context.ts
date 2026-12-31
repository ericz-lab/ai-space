import { createContext, useContext, useLayoutEffect, useRef } from "react";
import type { MdOptions } from "../../chat-markdown.ts";

/**
 * What the transcript's pieces need from the page around them (docs/develop.md#transcript): the
 * session's directory (paths read relative to it) and the shell's callbacks, each a no-op until the
 * shell gives one, so a renderer never checks whether a panel exists.
 */
export type TranscriptActions = {
  cwd: string;
  /** Open a file of the session in the Files panel, at a line when one is known. */
  onOpenFile: (path: string, line?: number) => void;
  /** Open the Changes panel at a turn's changes (`turn:<n>`). */
  onReview: (turnId: string) => void;
  /** How a reply's Markdown reaches what it names on the agent's machine (its pictures, the files it links to). */
  md?: MdOptions;
  /** Where a picture sent earlier is served from, by its id. */
  sentImage?: (id: string) => string;
};

export const noop = () => {};
export const TranscriptContext = createContext<TranscriptActions>({ cwd: "", onOpenFile: noop, onReview: noop });
export const useTranscriptActions = () => useContext(TranscriptContext);

/**
 * Keep a toggle where the reader sees it: opening or closing what is above or below it must not move
 * it on the screen. Call `mark()` before the state changes; after the render the scrolling box is
 * moved by however far the toggle moved (Paseo's and t3code's rule: the trigger stays at the same y).
 */
export function useKeepPlace<T extends HTMLElement>(dep: unknown) {
  const ref = useRef<T>(null);
  const before = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const top = before.current;
    before.current = null;
    if (!el || top === null) return;
    const box = el.closest<HTMLElement>(".develop-scroll, .chat-body");
    const moved = el.getBoundingClientRect().top - top;
    if (box && moved) box.scrollTop += moved;
  }, [dep]);
  return { ref, mark: () => (before.current = ref.current?.getBoundingClientRect().top ?? null) };
}
