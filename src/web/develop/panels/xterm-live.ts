import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { fieldsOrNull } from "../../../space/decode.ts";
import { type Modifiers, NO_MODIFIERS, type TerminalKey, keySequence, typedSequence } from "../../terminal-keys.ts";
import { currentAppearance, luminance, onAppearance } from "../../theme.ts";

/**
 * The live xterm the Develop page's Terminal tab and its CLI screen share: one xterm per Develop
 * session, kept outside React while the page is open, connected through the web terminal's own
 * routes (`POST /api/terminal/sessions` for a ticket, then the socket; docs/terminal.md). Each caller
 * makes its own set with `xtermLives`, so the two keep their own screens, passphrase and sticky keys.
 */

export type Live = { term: XTerm; fit: FitAddon; host: HTMLDivElement; ws?: WebSocket; state: "connecting" | "open" | "closed"; note: string; typed: string[]; seen: Set<() => void> };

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
  onOpen?: (l: Live) => void;
  /** The note shown under a closed live, from the socket's close reason (default: the reason). */
  closeNote?: (reason: string) => string;
  onClose?: (l: Live) => void;
};

export function xtermLives(hostClass: string) {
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
        const term = new XTerm({ cursorBlink: true, fontSize: 13, fontFamily: FONT, theme: themeOf(), scrollback: 5000 });
        const fit = new FitAddon();
        term.loadAddon(fit);
        const host = document.createElement("div");
        host.className = hostClass;
        l = { term, fit, host, state: "closed", note: "", typed: [], seen: new Set() };
        lives.set(session, l);
      }
      return l;
    },

    connect(l: Live, hooks: Hooks) {
      bump(l, { state: "connecting", note: "" });
      const { term } = l;
      void (async () => {
        let ticket: string;
        try {
          const r = await fetch("/api/terminal/sessions", { method: "POST", headers: { "content-type": "application/json", ...(kit.passphrase ? { "x-terminal-passphrase": kit.passphrase } : {}) }, body: JSON.stringify({ cols: term.cols, rows: term.rows, ...hooks.body }) });
          const j = fieldsOrNull(await r.json().catch(() => null)) ?? {};
          const error = typeof j.error === "string" ? j.error : "";
          if (!r.ok || j.ok !== true || typeof j.ticket !== "string") {
            if (r.status === 401) {
              kit.passphrase = "";
              hooks.onPassphrase(error || "passphrase required");
              bump(l, { state: "closed", note: "" });
              return;
            }
            throw new Error(error || `HTTP ${r.status}`);
          }
          ticket = j.ticket;
        } catch (e) {
          bump(l, { state: "closed", note: (e as Error).message });
          return;
        }
        const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/terminal/ws?ticket=${encodeURIComponent(ticket)}`);
        ws.binaryType = "arraybuffer";
        l.ws = ws;
        const enc = new TextEncoder();
        ws.onopen = () => {
          bump(l, { state: "open" });
          ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
          hooks.onOpen?.(l);
        };
        ws.onmessage = (e) => {
          if (typeof e.data !== "string") term.write(new Uint8Array(e.data as ArrayBuffer));
        };
        ws.onclose = (e) => {
          if (l.ws === ws) bump(l, { state: "closed", note: hooks.closeNote ? hooks.closeNote(e.reason) : e.reason || "" });
          hooks.onClose?.(l);
        };
        const subs = [
          term.onData((d) => {
            const { data, spent } = typedSequence(d, mods.value);
            if (spent) mods.set(NO_MODIFIERS);
            if (ws.readyState === 1) ws.send(enc.encode(data));
          }),
          term.onBinary((d) => ws.readyState === 1 && ws.send(Uint8Array.from(d, (ch) => ch.charCodeAt(0)))),
          term.onResize(({ cols, rows }) => ws.readyState === 1 && ws.send(JSON.stringify({ type: "resize", cols, rows }))),
        ];
        ws.addEventListener("close", () => subs.forEach((s) => s.dispose()));
      })();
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
      l.ws?.close();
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
