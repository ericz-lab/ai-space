/**
 * The hold keys of voice under Wayland (src/shared/key-modes.ts `portal`): each key on in
 * Preferences is a shortcut of xdg-desktop-portal's GlobalShortcuts (src/main/linux/global-shortcuts.ts),
 * whose press and release (`Activated`, `Deactivated`) go through the same hold rules as the
 * native hook's keys (src/shared/hold-key.ts): held 0.25 s it records, letting go ends it, and a
 * backend that reports no release makes it a toggle (`PortalHold`). No Electron.
 */
import { HOLD_DELAY_MS, HoldRules, PortalHold } from "../../shared/hold-key.ts";
import { PORTAL_ID, PORTAL_TRIGGER } from "../../shared/key-modes.ts";
import type { HoldBinding } from "../voice-keys.ts";
import type { Bus } from "./dbus.ts";
import { type PortalState, PortalShortcuts } from "./global-shortcuts.ts";

/** The code the portal's key has in its own rules (no other key is ever fed to them). */
const PORTAL_CODE = 0x1_0000;

export type PortalKeysDeps = {
  connect: () => Promise<Bus>;
  log: (line: string) => void;
  appId?: string;
  /** The shortcut's name in the system's dialog. */
  describe: (id: "dictation" | "notes") => string;
  onState: (s: PortalState) => void;
  /** A press of a bound key was seen (Preferences' first-use check). */
  onSeen?: (id: string) => void;
  now?: () => number;
};

type Bound = { b: HoldBinding; rules: HoldRules; hold: PortalHold; timer?: ReturnType<typeof setTimeout> };

export class PortalKeys {
  private readonly portal: PortalShortcuts;
  private bound = new Map<string, Bound>();
  private asked = "";

  constructor(private readonly d: PortalKeysDeps) {
    this.portal = new PortalShortcuts({
      connect: d.connect,
      log: d.log,
      ...(d.appId ? { appId: d.appId } : {}),
      onState: d.onState,
      onKey: (id, down) => this.key(id, down),
    });
  }

  get state(): PortalState {
    return this.portal.state;
  }

  /** The keys to bind now (`id` is "dictation" or "notes"); the same set again keeps the session. */
  set(bindings: HoldBinding[]): void {
    const ask = bindings.map((b) => b.id).sort().join(",");
    for (const x of this.bound.values()) if (x.timer) clearTimeout(x.timer);
    this.bound = new Map(bindings.map((b) => [portalId(b.id), { b, rules: new HoldRules(PORTAL_CODE), hold: new PortalHold() }]));
    if (ask === this.asked && this.portal.state.state !== "unavailable" && this.portal.state.state !== "off") return;
    this.asked = ask;
    if (!bindings.length) return this.portal.stop();
    void this.portal.start(
      bindings.map((b) => {
        const id = b.id === "notes" ? "notes" : "dictation";
        return { id: PORTAL_ID[id], description: this.d.describe(id), preferredTrigger: PORTAL_TRIGGER[id] };
      }),
    );
  }

  /** Asks the portal again (after it refused or was lost). */
  retry(): void {
    this.asked = "";
    this.set([...this.bound.values()].map((x) => x.b));
  }

  configure(): Promise<boolean> {
    return this.portal.configure();
  }

  dispose(): void {
    this.set([]);
  }

  /** A press or release as the portal reports it (the tests feed it here too). */
  key(id: string, down: boolean): void {
    const x = this.bound.get(id);
    if (!x) return;
    const now = (this.d.now ?? Date.now)();
    const a = x.hold.feed(down, now);
    if (a === "none") return;
    if (a === "down") this.d.onSeen?.(x.b.id);
    this.act(x, x.rules.feed(PORTAL_CODE, a === "down", now));
  }

  private act(x: Bound, a: ReturnType<HoldRules["feed"]>): void {
    switch (a.kind) {
      case "arm":
        x.timer = setTimeout(() => {
          x.timer = undefined;
          this.act(x, x.rules.elapsed(a.token));
        }, HOLD_DELAY_MS);
        return;
      case "start":
        return x.b.start();
      case "stop":
        return x.b.stop();
      case "cancel":
        return x.b.cancel();
      case "none":
        return;
    }
  }
}

const portalId = (id: string) => (id === "notes" ? PORTAL_ID.notes : PORTAL_ID.dictation);
