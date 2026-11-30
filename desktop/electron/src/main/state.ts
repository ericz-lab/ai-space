/**
 * The window's state in one place (src/shared/state.ts): parts are changed here and the whole is
 * sent once per tick to whoever listens (the window). A feature keeps its own part under
 * `features.<name>`. No Electron here.
 */
import type { ClientState } from "../shared/state.ts";

export class StateHub {
  private pending = false;
  private readonly listeners = new Set<(s: ClientState) => void>();

  constructor(private s: ClientState) {}

  get(): ClientState {
    return this.s;
  }

  /** Changes some parts; listeners hear of it once, after the current tick. */
  set(patch: Partial<ClientState>): void {
    this.s = { ...this.s, ...patch };
    this.changed();
  }

  /** A feature's own part. */
  feature(name: string, value: unknown): void {
    this.set({ features: { ...this.s.features, [name]: value } });
  }

  changed(): void {
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      this.pending = false;
      for (const l of this.listeners) l(this.s);
    });
  }

  onChange(fn: (s: ClientState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
