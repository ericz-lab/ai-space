import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { Key } from "../../i18n.ts";
import { type TerminalSay, afterCopy } from "../../TerminalNotice.tsx";
import { takeClipboardKeys, takeCopies } from "../../terminal-copy.ts";
import { takeCellWidths } from "../../terminal-width.ts";
import { type Modifiers, NO_MODIFIERS, type TerminalKey, keySequence, typedSequence } from "../../terminal-keys.ts";
import { CLOSED_REASON, type LinkState, TerminalLink, keptSessions } from "../../terminal-link.ts";
import { currentAppearance, luminance, onAppearance } from "../../theme.ts";

/**
 * The live xterm the Develop page's Terminal tab and its CLI screen share: one xterm per Develop
 * session, kept outside React while the page is open, connected through the web terminal's own
 * routes and taken up again by itself after a lost connection (terminal-link.ts; docs/terminal.md).
 * Each caller makes its own set with `xtermLives`, so the two keep their own screens, passphrase and
 * sticky keys, and its own name for the sessions the browser tab remembers.
 */

export type Live = { term: XTerm; fit: FitAddon; host: HTMLDivElement; link?: TerminalLink; state: LinkState; note: string; typed: string[]; seen: Set<() => void>; unwire?: () => void; /** For the passphrase, or no session was opened: showing it connects again. */ waits?: boolean; /** What the page has to say over it. */ say?: TerminalSay };

const FONT = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';
// The Develop terminals' colours: ground, text, cursor and selection from the panel's appearance, and
// on a light ground the few ANSI colours xterm's defaults leave unreadable. The Terminal window
// (src/web/Terminal.tsx) has a fuller ANSI set of its own.
const themeOf = () => {
  const { terminal, terminalText, selection } = currentAppearance().resolved;
  const dark = luminance(terminal) < 0.3;
  return { background: terminal, foreground: terminalText, cursor: terminalText, cursorAccent: terminal, selectionBackground: selection, ...(dark ? { black: terminal } : { black: "#1d1d1f", white: "#e5e5ea", brightWhite: "#ffffff", yellow: "#b45309", brightYellow: "#d97706" }) };
};

const every = new Set<Map<number, Live>>();
onAppearance(() => {
  for (const lives of every) for (const l of lives.values()) l.term.options.theme = themeOf();
});

/** What a caller's connection does beyond the shared steps. */
type Hooks = {
  /** Added to the session request: `develop` names the session, the CLI adds `cli: true`. */
  body: Record<string, unknown>;
  /** The terminal asked for its passphrase (401); the live is left closed with no note. */
  onPassphrase: (why: string) => void;
  /** The first time its shell is there on this page. */
  onOpen?: (l: Live) => void;
  /** Its session ended. */
  onClose?: (l: Live) => void;
};

const kept = keptSessions();

/** A closed live's note: the Space's reasons in words, anything else as it came. */
export const closedNote = (note: string, t: (key: Key) => string): string => (CLOSED_REASON[note] ? t(CLOSED_REASON[note]) : note);

/** `name`: this set's own among what the browser tab remembers. */
export function xtermLives(hostClass: string, name: string) {
  /** The lives by Develop session, for as long as the page is open. */
  const lives = new Map<number, Live>();
  every.add(lives);

  /** The sticky Ctrl and Alt of the key row, shared by this set's lives (one shows at a time). */
  const mods = {
    value: NO_MODIFIERS as Modifiers,
    listeners: new Set<(m: Modifiers) => void>(),
    set(m: Modifiers) {
      this.value = m;
      for (const f of this.listeners) f(m);
    },
  };

  const bump = (l: Live, patch: Partial<Live>) => {
    Object.assign(l, patch);
    for (const f of l.seen) f();
  };

  const kit = {
    lives,
    mods,
    /** The terminal's passphrase typed here, in memory only (docs/terminal.md#trust-boundary). */
    passphrase: "",

    liveFor(session: number): Live {
      let l = lives.get(session);
      if (!l) {
        const term = new XTerm({ cursorBlink: true, fontSize: 13, fontFamily: FONT, theme: themeOf(), scrollback: 5000, allowProposedApi: true });
        takeCellWidths(term);
        const fit = new FitAddon();
        term.loadAddon(fit);
        const host = document.createElement("div");
        host.className = hostClass;
        l = { term, fit, host, state: "closed", note: "", typed: [], seen: new Set() };
        const live = l;
        takeCopies(term, (text) => bump(live, { say: afterCopy(text, live.say) }));
        takeClipboardKeys(term, (text) => bump(live, { say: { kind: "copy", text } }));
        lives.set(session, l);
      }
      return l;
    },

    /** The sessions this browser tab had before its page was loaded anew, by their number here. */
    remembered: (): number[] => kept.list(`${name}:`).map((k) => Number(k.name.slice(name.length + 1))).filter(Number.isSafeInteger),

    /** Whether a live that shows has to be connected: it never was, or it waits for the person or for its shell. */
    idle: (l: Live): boolean => l.state === "closed" && (!l.link || !!l.waits || l.link.resumes),

    /** Start the live's session, or take up the one it had. */
    connect(session: number, l: Live, hooks: Hooks) {
      const { term } = l;
      bump(l, { note: "", waits: false });
      if (l.link) return l.link.start();
      let opened = false;
      const link = new TerminalLink({
        base: "/api/terminal",
        ask: hooks.body,
        headers: (): Record<string, string> => (kit.passphrase ? { "x-terminal-passphrase": kit.passphrase } : {}),
        size: () => ({ cols: term.cols, rows: term.rows }),
        slot: kept.slot(`${name}:${session}`),
        draw: (data, drawn) => term.write(data, drawn),
        onState: (state) => {
          bump(l, { state, ...(state === "closed" ? {} : { note: "" }) });
          if (state !== "open" || opened) return;
          opened = true;
          hooks.onOpen?.(l);
        },
        onError: (error) => bump(l, { note: error }),
        onEnded: (e) => {
          if (e.kind === "passphrase") {
            kit.passphrase = "";
            hooks.onPassphrase(e.error);
            return bump(l, { note: "", waits: true });
          }
          bump(l, { note: e.kind === "failed" ? e.error : e.kind === "closed" ? e.reason : e.kind === "gone" ? "gone" : "", waits: e.kind === "failed" });
          if (e.kind !== "failed") hooks.onClose?.(l);
        },
      });
      const enc = new TextEncoder();
      const subs = [
        term.onData((d) => {
          const { data, spent } = typedSequence(d, mods.value);
          if (spent) mods.set(NO_MODIFIERS);
          if (!link.send(enc.encode(data))) kit.say(l, { kind: "paste-too-long" });
        }),
        term.onBinary((d) => link.send(Uint8Array.from(d, (ch) => ch.charCodeAt(0)))),
        term.onResize(({ cols, rows }) => link.resize(cols, rows)),
      ];
      l.link = link;
      l.unwire = () => {
        for (const x of subs) x.dispose();
      };
      link.start();
    },

    /** Say something over a live's terminal, or nothing any more. */
    say: (l: Live, say: TerminalSay | undefined) => bump(l, { say }),

    /** Forget a live's ended session, for a new one on the same screen. */
    again(l: Live) {
      l.unwire?.();
      l.link = undefined;
      l.term.reset();
    },

    /** A key of the phone's key row, into the live as typed. */
    pressKey(l: Live | undefined, k: TerminalKey) {
      if (!l) return;
      if (k.kind.type === "modifier") {
        mods.set({ ...mods.value, [k.kind.which]: !mods.value[k.kind.which] });
        return;
      }
      if (k.kind.type === "hideKeyboard") {
        l.term.blur();
        return;
      }
      const cur = mods.value;
      if (cur.ctrl || cur.alt) mods.set(NO_MODIFIERS);
      const seq = keySequence(k, l.term.modes.applicationCursorKeysMode, cur);
      if (seq) l.term.input(seq);
    },

    /**
     * Put a session's live into `box` while it shows, fitted to it; `first` runs on the first frame
     * (to connect). Returns the effect's cleanup.
     */
    /** Close and forget one live (a terminal the person closed): its socket, its screen. */
    drop(session: number) {
      const l = lives.get(session);
      if (!l) return;
      lives.delete(session);
      l.link?.close();
      l.host.remove();
      l.term.dispose();
    },
    attach(session: number, box: HTMLDivElement, tick: () => void, first: (l: Live) => void) {
      const l = kit.liveFor(session);
      l.seen.add(tick);
      box.appendChild(l.host);
      if (!l.term.element) l.term.open(l.host);
      const fit = () => {
        try {
          l.fit.fit();
        } catch {
          /* not measurable yet */
        }
      };
      const raf = requestAnimationFrame(() => {
        fit();
        first(l);
        l.term.focus();
      });
      const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
      ro?.observe(box);
      return () => {
        cancelAnimationFrame(raf);
        ro?.disconnect();
        l.seen.delete(tick);
        l.host.remove();
      };
    },
  };
  return kit;
}
