import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ComponentView } from "../../space/components/types.ts";
import { type BoardNews, type DashboardView, dashboardItem, dashboardLayout } from "../../space/dashboards/types.ts";
import { type Decoder, array, boolean, decodeValue, number, nullable, object, optional, string, tagged, unknown } from "../../space/decode.ts";
import { type WidgetInfo, getJson } from "../api.ts";
import { pollWhileVisible } from "../poll.ts";
import { watchWhileVisible } from "../watch-stream.ts";
import type { Editable, SaveAnswer } from "./board-rules.ts";

/**
 * What the cards of every open place share: one news stream, the widgets' data, the components and
 * their states. A browser keeps six connections to a host, so the page has one stream and not one a card.
 */

/** This page's name on the news it causes itself. */
const PAGE = Math.random().toString(36).slice(2, 12);
export const newItemId = () => Math.random().toString(36).slice(2, 12);

// ------------------------------------------------------------------ news

const newsShape: Decoder<BoardNews> = tagged("type", {
  dashboards: object({ type: (): "dashboards" => "dashboards" }),
  component: object({ type: (): "component" => "component", id: string, version: nullable(number) }),
  state: object({ type: (): "state" => "state", id: string, rev: number, by: nullable(string) }),
  widget: object({ type: (): "widget" => "widget", id: string }),
  interface: object({ type: (): "interface" => "interface", rev: number }),
});

type Listener = { news: (n: BoardNews) => void; again: () => void };
const listeners = new Set<Listener>();
let closeStream: (() => void) | undefined;

/** Follow the Server's news while mounted. `again`: the stream was away for a time, so read what you show again. */
export function watchBoards(l: Listener): () => void {
  listeners.add(l);
  // Opened in a background tab: the stream starts when the tab is first shown and tells of no gap, so what was read before is read again.
  const shown = () => {
    if (document.hidden) return;
    document.removeEventListener("visibilitychange", shown);
    l.again();
  };
  if (document.hidden) document.addEventListener("visibilitychange", shown);
  closeStream ??= watchWhileVisible("/api/dashboards/watch", {
    news: (raw) => {
      const n = decodeValue(raw, newsShape, "dashboards/watch");
      for (const x of listeners) x.news(n);
    },
    resync: () => {
      for (const x of listeners) x.again();
    },
  });
  return () => {
    listeners.delete(l);
    document.removeEventListener("visibilitychange", shown);
    if (listeners.size) return;
    closeStream?.();
    closeStream = undefined;
  };
}

// ------------------------------------------------------------------ a list read once for every card

/** One answer of the Server kept for the page: read when first shown, again on `every` ms or news, and kept on screen meanwhile. */
export class Shared<T> {
  private snap: { data: T | null; error: string | null } = { data: null, error: null };
  private readonly subs = new Set<() => void>();
  private at = 0;
  private stop: (() => void) | undefined;
  private reading: Promise<void> | undefined;
  /** Something changed while a read was under way, which may have missed it. */
  private behind = false;

  constructor(
    private readonly read: () => Promise<T>,
    private readonly opts: { every?: number; news?: (n: BoardNews) => boolean; fresh: number },
  ) {}

  readonly subscribe = (fn: () => void) => {
    this.subs.add(fn);
    if (this.subs.size === 1) {
      if (Date.now() - this.at > this.opts.fresh) void this.load();
      const stops = [
        ...(this.opts.every ? [pollWhileVisible(() => this.load(), this.opts.every)] : []),
        ...(this.opts.news ? [watchBoards({ news: (n) => void (this.opts.news!(n) && this.load()), again: () => void this.load() })] : []),
      ];
      this.stop = () => stops.forEach((s) => s());
    }
    return () => {
      this.subs.delete(fn);
      if (!this.subs.size) this.stop?.();
    };
  };
  readonly get = () => this.snap;

  load(): Promise<void> {
    if (this.reading) {
      this.behind = true;
      return this.reading;
    }
    this.behind = false;
    return (this.reading = this.read()
      .then((data) => {
        this.at = Date.now();
        this.set({ data, error: null });
      })
      .catch((e: Error) => this.set({ data: this.snap.data, error: e.message }))
      .then(() => {
        this.reading = undefined;
        if (this.behind) return this.load();
      }));
  }

  change(fn: (data: T) => T): void {
    if (this.snap.data !== null) this.set({ ...this.snap, data: fn(this.snap.data) });
  }

  private set(snap: { data: T | null; error: string | null }) {
    this.snap = snap;
    for (const fn of this.subs) fn();
  }
}

const widgets = new Shared(async () => (await getJson<{ widgets: WidgetInfo[] }>("/api/widgets")).widgets, { every: 300_000, news: (n) => n.type === "widget", fresh: 60_000 });
const components = new Shared(async () => (await getJson<{ components: ComponentView[] }>("/api/components")).components, { news: (n) => n.type === "component", fresh: 0 });

/** The widgets with their data, as the panel's own cards have them; refreshed every five minutes, and when an agent or a tick changed one made here. */
export const useWidgets = () => useSyncExternalStore(widgets.subscribe, widgets.get, widgets.get);
/**
 * Whether the widgets `refs` name were looked for. One the list does not have may belong to an app that
 * arrived since the list was read, so it is read again, once for the same missing ones.
 */
export function useWidgetsFor(refs: string[]): boolean {
  const { data } = useWidgets();
  const missing = data ? missingWidgets(refs, data).join(" ") : "";
  const [asked, setAsked] = useState("");
  useEffect(() => {
    if (!missing) return;
    let here = true;
    void widgets.load().then(() => here && setAsked(missing));
    return () => void (here = false);
  }, [missing]);
  return !missing || missing === asked;
}
export const missingWidgets = (refs: string[], there: { id: string }[]) => refs.filter((r) => r.startsWith("widget:") && !there.some((w) => r === `widget:${w.id}`));
/** Read them again now: what one shows has changed. */
export const reloadWidgets = () => void widgets.load();
export const updateWidget = (w: WidgetInfo) => widgets.change((all) => all.map((x) => (x.id === w.id ? { ...x, ...w } : x)));
export const useComponents = () => useSyncExternalStore(components.subscribe, components.get, components.get);

// ------------------------------------------------------------------ dashboards

const boardAnswer = object({
  ok: boolean,
  error: optional(string),
  dashboard: optional(object({ id: string, title: string, items: array(dashboardItem), layout: optional(dashboardLayout), createdAt: number, updatedAt: number })),
});
const stateAnswer = object({ ok: boolean, error: optional(string), rev: optional(number) });

/** Saves a dashboard's cards, title and layout, made on `base`. */
export async function saveBoard(base: DashboardView, next: Editable): Promise<SaveAnswer> {
  try {
    const r = await fetch(`/api/dashboards/${encodeURIComponent(base.id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...(next.title !== base.title ? { title: next.title } : {}), ...(next.layout && next.layout !== base.layout ? { layout: next.layout } : {}), items: next.items, base: base.updatedAt }) });
    const j = decodeValue(await r.json(), boardAnswer, "dashboard");
    if (j.ok && j.dashboard) return { saved: j.dashboard };
    if (r.status === 409 && j.dashboard) return { newer: j.dashboard };
    return r.status >= 500 ? { failed: j.error ?? `HTTP ${r.status}` } : { refused: j.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { failed: (e as Error).message };
  }
}

/** Reads the shell's lists again when a dashboard changed elsewhere: another window, an agent. */
export function useBoardNews(reload: () => void): void {
  const now = useRef(reload);
  now.current = reload;
  useEffect(() => watchBoards({ news: (n) => n.type === "dashboards" && now.current(), again: () => now.current() }), []);
}

// ------------------------------------------------------------------ a component's state

/** One component's state, the same in every frame of this page and, through the Server, of every other. */
class SharedState {
  private value: unknown;
  private known = false;
  private rev = -1;
  private unsent = false;
  private sending = false;
  private readonly frames = new Map<object, { state: (v: unknown) => void; error: (e: string | null) => void }>();
  private stop: (() => void) | undefined;

  constructor(private readonly id: string) {}

  add(frame: object, to: { state: (v: unknown) => void; error: (e: string | null) => void }): () => void {
    this.frames.set(frame, to);
    this.stop ??= watchBoards({ news: (n) => void (n.type === "state" && n.id === this.id && this.heard(n.rev, n.by)), again: () => void (this.unsent ? this.send() : this.read()) });
    return () => {
      this.frames.delete(frame);
      if (this.frames.size) return;
      this.stop?.();
      this.stop = undefined;
      if (!this.unsent && !this.sending) states.delete(this.id);
    };
  }

  /** A frame drew the state it was served with; it gets a newer one if there is one here. */
  ready(frame: object, rev: number) {
    if (this.known && (this.unsent || this.sending || this.rev > rev)) this.frames.get(frame)?.state(this.value);
    else this.rev = Math.max(this.rev, rev);
  }

  set(frame: object, value: unknown) {
    this.value = value;
    this.known = true;
    for (const [f, to] of this.frames) if (f !== frame) to.state(value);
    this.unsent = true;
    void this.send();
  }

  async send() {
    if (this.sending) return;
    this.sending = true;
    let error: string | null = null;
    while (this.unsent && error === null) {
      this.unsent = false;
      try {
        const r = await fetch(`/api/components/${encodeURIComponent(this.id)}/state`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ state: this.value, by: PAGE }) });
        const j = decodeValue(await r.json(), stateAnswer, "component state");
        if (!j.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
        this.rev = Math.max(this.rev, j.rev ?? 0);
      } catch (e) {
        this.unsent = true;
        error = (e as Error).message;
      }
    }
    this.sending = false;
    for (const to of this.frames.values()) to.error(error);
  }

  private heard(rev: number, by: string | null) {
    if (by === PAGE || rev <= this.rev) return;
    void this.read();
  }

  /** What another page wrote; an own value still on its way out wins. */
  private async read() {
    if (this.unsent || this.sending) return;
    try {
      const r = await getJson<{ state: unknown; rev: number }>(`/api/components/${encodeURIComponent(this.id)}/state`);
      if (this.unsent || this.sending || r.rev <= this.rev) return;
      this.rev = r.rev;
      this.value = decodeValue(r.state, unknown, "component state");
      this.known = true;
      for (const to of this.frames.values()) to.state(this.value);
    } catch {
      // The next news, or the stream coming back, reads it again.
    }
  }
}

const states = new Map<string, SharedState>();
export function sharedState(id: string): SharedState {
  let s = states.get(id);
  if (!s) states.set(id, (s = new SharedState(id)));
  return s;
}
