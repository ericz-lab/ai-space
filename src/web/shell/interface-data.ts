/**
 * The Space's interface document in this page (docs/interface.md): read at load and on the Server's
 * news, changed with what the person does shown at once, and its look handed to theme.ts to paint. The
 * last answer stays in this browser, so the next load draws it from the first frame. A Server without
 * the route leaves the defaults, and nothing is said about it.
 */
import { useSyncExternalStore } from "react";
import { decodeValue, fieldsOrNull } from "../../space/decode.ts";
import { type Change, DEFAULT_INTERFACE, type Interface, type InterfacePatch, type InterfaceView } from "../../space/interface/types.ts";
import { fetchEarly } from "../early.ts";
import { type KV, browserStorage, storedIn } from "../storage.ts";
import { INTERFACE_KEY, paintLook } from "../theme.ts";
import { watchBoards } from "./board-data.ts";
import { interfaceView, noticeOf, patched, sameChange } from "./interface-rules.ts";

const PATH = "/api/interface";
/** Makes a change of the document as it is; null when there is nothing left to change. */
export type MakeChange = (now: Interface) => InterfacePatch | null;

export type InterfaceState = {
  /** What to draw: the document with the changes still on their way, or the defaults. */
  now: Interface;
  /** The document itself, with those changes, also while the defaults are drawn. */
  doc: Interface;
  /** The Server's last answer; null before the first and from a Server without the route. */
  view: InterfaceView | null;
  /** The defaults are drawn whatever the document says: `asked` for in the address, or it could not be drawn (`broken`). */
  plain: "asked" | "broken" | null;
  /** An agent's change to tell of, while it is the newest one. */
  notice: Change | null;
  /** Why the last change was not saved. */
  failed: string | null;
};

/** A change made on an old version is made again on the new one, this often. */
const TRIES = 4;

type Deps = { fetch: (path: string, init?: RequestInit) => Promise<Response>; kv: () => KV | null; paint: typeof paintLook };

export class InterfaceStore {
  private state: InterfaceState = { now: DEFAULT_INTERFACE, doc: DEFAULT_INTERFACE, view: null, plain: null, notice: null, failed: null };
  private readonly subs = new Set<() => void>();
  private readonly queue: MakeChange[] = [];
  private sending = false;
  /** An answer came since the page opened: what comes after it is news. */
  private met = false;
  private reads = 0;
  /** The newest version the news named. */
  private told = 0;
  private readonly kept;

  constructor(private readonly deps: Deps) {
    this.kept = storedIn(deps.kv);
  }

  readonly get = () => this.state;
  readonly subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  };

  /** Draws what this browser kept, before the first render. */
  start(plain: boolean): void {
    const raw = this.kept.getJson(INTERFACE_KEY);
    let view: InterfaceView | null = null;
    try {
      if (raw !== undefined) view = decodeValue(raw, interfaceView, INTERFACE_KEY);
    } catch {
      this.kept.remove(INTERFACE_KEY);
    }
    this.set({ view, plain: plain ? "asked" : null });
  }

  /** The page could not be drawn with the document: from here on with the defaults. */
  broken(): void {
    this.set({ plain: this.state.plain ?? "broken", notice: null });
  }

  async load(): Promise<void> {
    const n = ++this.reads;
    let view: InterfaceView | null = null;
    try {
      const r = await this.deps.fetch(PATH);
      if (r.status !== 404) {
        // Not JSON: an older Server's page, or something between here and there that is not the Server.
        if (!r.ok) return;
        view = decodeValue(await r.json(), interfaceView, PATH);
      }
    } catch {
      return;
    }
    // A change made meanwhile has the newer answer.
    if (n === this.reads) this.accept(view);
  }

  /** The Server's news: read again unless this page has it already or is about to. */
  heard(rev: number): void {
    this.told = rev;
    if (!this.sending && rev !== this.state.view?.rev) void this.load();
  }

  /** Changes the document: shown at once, saved behind it, one save at a time. */
  change(make: MakeChange): void {
    if (!this.state.view) return;
    this.queue.push(make);
    this.set({ failed: null });
    void this.drain();
  }

  /** Takes back the newest change this page knows of. When there is a newer one, that is shown instead and nothing is undone. */
  undo(): Promise<void> {
    return this.whole("POST", `${PATH}/undo`, { base: this.state.view?.rev });
  }

  /** Everything back to the defaults, which can be undone too. */
  restore(): Promise<void> {
    return this.whole("DELETE", PATH);
  }

  closeNotice(): void {
    this.set({ notice: null });
  }
  closeFailed(): void {
    this.set({ failed: null });
  }

  private async drain(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    for (let tries = 1; this.queue.length; ) {
      const view = this.state.view!;
      const patch = this.queue[0]!(view.interface);
      const r = patch ? await this.send("PATCH", PATH, { ...patch, base: view.rev }) : null;
      if (r && "newer" in r && tries++ < TRIES) {
        this.accept(r.newer);
        continue;
      }
      tries = 1;
      this.queue.shift();
      if (r && "saved" in r) this.accept(r.saved);
      else this.set(r ? { failed: "failed" in r ? r.failed : "HTTP 409" } : {});
    }
    this.sending = false;
    if (this.told > (this.state.view?.rev ?? 0)) void this.load();
  }

  private async whole(method: string, path: string, body?: unknown): Promise<void> {
    const r = await this.send(method, path, body);
    if ("failed" in r) this.set({ failed: r.failed });
    else this.accept("saved" in r ? r.saved : r.newer);
  }

  private async send(method: string, path: string, body?: unknown): Promise<{ saved: InterfaceView } | { newer: InterfaceView } | { failed: string }> {
    this.reads++;
    try {
      const r = await this.deps.fetch(path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const raw: unknown = await r.json();
      if (r.ok) return { saved: decodeValue(raw, interfaceView, path) };
      const said = fieldsOrNull(raw);
      if (r.status === 409 && said?.view) return { newer: decodeValue(said.view, interfaceView, path) };
      const error = said?.error;
      return { failed: typeof error === "string" ? error : `HTTP ${r.status}` };
    } catch (e) {
      return { failed: e instanceof Error ? e.message : String(e) };
    }
  }

  private accept(view: InterfaceView | null): void {
    const { view: before, notice } = this.state;
    const news = this.met && view && !this.state.plain ? noticeOf(before, view) : null;
    this.met = true;
    if (view) this.kept.setJson(INTERFACE_KEY, view);
    else this.kept.remove(INTERFACE_KEY);
    // Undo takes back the newest change, so a notice goes as soon as its change is not that one.
    this.set({ view, notice: news ?? (sameChange(notice, view?.changes[0]) ? notice : null) });
  }

  private set(next: Partial<Omit<InterfaceState, "now" | "doc">>): void {
    const state = { ...this.state, ...next };
    const base = state.view?.interface ?? DEFAULT_INTERFACE;
    state.doc = this.queue.reduce((doc, make) => patched(doc, make(doc) ?? {}), base);
    state.now = state.plain ? DEFAULT_INTERFACE : state.doc;
    const repaint = state.now.look !== this.state.now.look;
    this.state = state;
    if (repaint) this.deps.paint(state.now.look);
    for (const fn of this.subs) fn();
  }
}

/** `/?interface=default`: the shell without any of the document, for a layout that cannot be used. Read once, with the page. */
export const PLAIN_PARAM = "interface";
export const asksPlain = (search: string) => new URLSearchParams(search).get(PLAIN_PARAM) === "default";
export const PLAIN_ASKED = typeof location !== "undefined" && asksPlain(location.search);

const store = new InterfaceStore({ fetch: fetchEarly, kv: browserStorage, paint: paintLook });

export const startInterface = () => store.start(PLAIN_ASKED);
export const loadInterface = () => store.load();
export const changeInterface = (make: MakeChange) => store.change(make);
export const undoInterface = () => store.undo();
export const restoreInterface = () => store.restore();
export const interfaceBroken = () => store.broken();
export const closeInterfaceNotice = () => store.closeNotice();
export const closeInterfaceFailed = () => store.closeFailed();
export const interfaceNow = store.get;
export const useInterface = (): InterfaceState => useSyncExternalStore(store.subscribe, store.get, store.get);

/** Follows the Server's news while the shell is open. */
export const followInterface = (): (() => void) => watchBoards({ news: (n) => n.type === "interface" && store.heard(n.rev), again: () => void store.load() });
