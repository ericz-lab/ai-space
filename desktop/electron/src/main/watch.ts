/**
 * `GET /api/agents/watch`: the Space's stream of run news. Any news is a reason to read the list
 * again sooner than the renderer's 5 s poll; the news itself is not used. No Electron here.
 */
import type { SpaceClient } from "./space-client.ts";

export class RunWatch {
  private ctrl: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly client: SpaceClient,
    private readonly onNews: () => void,
    private readonly debounceMs = 400,
  ) {}

  get running(): boolean {
    return this.ctrl !== null;
  }

  start(): void {
    if (this.ctrl) return;
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    void this.loop(ctrl);
  }

  stop(): void {
    this.ctrl?.abort();
    this.ctrl = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private news(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.onNews();
    }, this.debounceMs);
  }

  private async loop(ctrl: AbortController): Promise<void> {
    let wait = 2_000;
    while (!ctrl.signal.aborted) {
      try {
        const r = await this.client.stream("/api/agents/watch", ctrl.signal);
        wait = 2_000;
        const reader = r.body!.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          if (lines.some((l) => l.startsWith("data:"))) this.news();
        }
      } catch {
        if (ctrl.signal.aborted) return;
      }
      await new Promise((res) => setTimeout(res, wait));
      wait = Math.min(wait * 2, 60_000);
    }
  }
}
