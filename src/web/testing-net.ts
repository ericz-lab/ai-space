import { jest } from "bun:test";

/**
 * A scripted network and page for the tests of what follows a stream (live-stream.ts, run-follow.ts,
 * watch-stream.ts): fake timers, a `fetch` whose answers the test gives one by one, and the page's
 * own events. `scripted()` puts them in place; its `restore` takes them away.
 */

const realFetch = globalThis.fetch;
const aborted = () => new DOMException("The operation was aborted.", "AbortError");

/** One request the page made, and what the test does with it. */
export class Asked {
  /** The page let go of it. */
  gone = false;
  private settle!: { resolve: (r: Response) => void; reject: (e: Error) => void };
  private out: ReadableStreamDefaultController<Uint8Array> | undefined;
  readonly answer = new Promise<Response>((resolve, reject) => (this.settle = { resolve, reject }));

  constructor(readonly url: string, readonly method: string, signal: AbortSignal | null | undefined) {
    const leave = () => {
      this.gone = true;
      this.settle.reject(aborted());
      try {
        this.out?.error(aborted());
      } catch {
        /* it had ended */
      }
    };
    if (signal?.aborted) leave();
    signal?.addEventListener("abort", leave);
  }

  /** The stream's headers, and its first words. */
  open(text = ": keepalive\n\n", headers: Record<string, string> = {}): this {
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (this.out = c), cancel: () => void (this.gone = true) });
    this.settle.resolve(new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", ...headers } }));
    return this.say(text);
  }
  say(text: string): this {
    this.out?.enqueue(new TextEncoder().encode(text));
    return this;
  }
  /** The connection ends, as a Server that restarts ends it. */
  end(): void {
    this.out?.close();
  }
  /** The connection breaks, or cannot be had. */
  drop(): void {
    const e = new TypeError("Load failed");
    this.settle.reject(e);
    try {
      this.out?.error(e);
    } catch {
      /* it had ended */
    }
  }
  /** Any other answer. */
  reply(r: Response): void {
    this.settle.resolve(r);
  }
  json(body: unknown, status = 200): void {
    this.reply(Response.json(body, { status }));
  }
}

/** Lets everything that waits on a promise run. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 60; i++) await Promise.resolve();
}

export function scripted() {
  jest.useFakeTimers();
  const asked: Asked[] = [];
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const a = new Asked(String(url), init?.method ?? "GET", init?.signal);
      a.answer.catch(() => {});
      asked.push(a);
      return a.answer;
    },
    { preconnect: realFetch.preconnect },
  );
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const win = new EventTarget();
  const net = { onLine: true };
  const before = (["document", "window", "navigator"] as const).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  for (const [k, value] of [["document", doc], ["window", win], ["navigator", net]] as const) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  return {
    /** Every request so far, the oldest first. */
    asked,
    doc: doc as unknown as Document,
    last: () => asked.at(-1)!,
    /** Time passes with the page awake, its timers running. */
    async pass(ms: number) {
      await settle();
      // In steps, so a timer set by what another one woke runs in its turn.
      for (let left = ms; left > 0; left -= 250) {
        jest.advanceTimersByTime(Math.min(250, left));
        await settle();
      }
    },
    /** Time passes with the page suspended, as iOS does it: no timer runs, then all that are due do. */
    async sleep(ms: number) {
      await settle();
      jest.setSystemTime(Date.now() + ms);
    },
    async hide(hidden: boolean) {
      doc.hidden = hidden;
      doc.dispatchEvent(new Event("visibilitychange"));
      await settle();
    },
    async online(onLine: boolean) {
      net.onLine = onLine;
      win.dispatchEvent(new Event(onLine ? "online" : "offline"));
      await settle();
    },
    async pageshow() {
      win.dispatchEvent(new Event("pageshow"));
      await settle();
    },
    restore() {
      jest.useRealTimers();
      globalThis.fetch = realFetch;
      for (const [k, d] of before) {
        if (d) Object.defineProperty(globalThis, k, d);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}
export type Scripted = ReturnType<typeof scripted>;
