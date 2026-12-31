/**
 * The conversation about a page. A message from the viewer goes into the conversation that made
 * the page (its origin, or the conversation the page was bound to since), so the agent that wrote
 * the source changes it and republishes. When there is none, it cannot be found, or continuing it
 * fails, the Space's built-in editor (`space/page-editor`) starts a conversation on the page's
 * exported files and the page is bound to it, so follow-ups continue there.
 *
 * The run belongs to the Space; this service reads its events into the message (reply, steps,
 * status), tells the open viewers, attaches again after a dropped stream or a restart, and notes
 * the version the agent published while it ran.
 */
import { kindById } from "./kinds/index.ts";
import { dropCopy, exportCopy, tidyCopies } from "./export.ts";
import { siteUrl, type Config } from "./config.ts";
import { PageError } from "./errors.ts";
import { sessionsOf } from "./origin.ts";
import { continueMessage, editorMessage, parseEvent, PUBLISH_COMMAND, type PageFacts } from "./prompt.ts";
import { findOwner, parseAgentId, SpaceError, type AgentRef, type ChatStart, type RunStream, type Space } from "./agents.ts";
import type { Chip, Message, Site, Store, Thread } from "./store.ts";
import { PAGE_EDITOR_NAME } from "../agents/builtin.ts";
import { SPACE_APP } from "../space-app.ts";

export type LiveEvent =
  | { type: "message"; message: MessageView }
  | { type: "site"; name: string }
  | { type: "thread"; thread: ThreadView }
  | { type: "thread-gone"; id: number };
export type ThreadView = Omit<Thread, "createdAt" | "resolvedAt"> & { createdAt: string; resolvedAt: string | null };

export function threadView(t: Thread): ThreadView {
  return { ...t, createdAt: new Date(t.createdAt).toISOString(), resolvedAt: t.resolvedAt ? new Date(t.resolvedAt).toISOString() : null };
}
export type MessageView = Omit<Message, "createdAt" | "finishedAt"> & { createdAt: string; finishedAt: string | null };

export function messageView(m: Message): MessageView {
  return { ...m, createdAt: new Date(m.createdAt).toISOString(), finishedAt: m.finishedAt ? new Date(m.finishedAt).toISOString() : null };
}

const MAX_STEPS = 40;
const MAX_TEXT = 4000;
const MAX_CHIPS = 12;

/** The chips a request carries: only what the overlay sends, trimmed. */
export function cleanChips(raw: unknown): Chip[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_CHIPS) throw new PageError("bad_request", 400, `chips: at most ${MAX_CHIPS}`);
  const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : undefined);
  return raw.map((c) => {
    const r = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
    if (r.kind !== "element" && r.kind !== "text" && r.kind !== "part" && r.kind !== "item") throw new PageError("bad_request", 400, "chip kind");
    const part = typeof r.part === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(r.part) ? r.part : undefined;
    const selector = r.kind === "part" || r.kind === "item" ? "" : str(r.selector, 600);
    if (selector === undefined) throw new PageError("bad_request", 400, "chip selector");
    if (r.kind === "part" && !part) throw new PageError("bad_request", 400, "chip part");
    const chip: Chip = { kind: r.kind, path: str(r.path, 500) || "/", selector };
    if (part) {
      chip.part = part;
      const title = str(r.partTitle, 120);
      if (title) chip.partTitle = title;
      const b = (r.box && typeof r.box === "object" ? r.box : null) as Record<string, unknown> | null;
      const n = (v: unknown) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e5;
      if (b && n(b.x) && n(b.y) && n(b.w) && n(b.h) && (b.w as number) >= 0 && (b.h as number) >= 0) {
        chip.box = { x: Math.round(b.x as number), y: Math.round(b.y as number), w: Math.round(b.w as number), h: Math.round(b.h as number) };
      }
    }
    const tag = str(r.tag, 40);
    const text = str(r.text, 600);
    const html = str(r.html, 2000);
    const quote = str(r.quote, 800);
    if (tag) chip.tag = tag;
    if (text) chip.text = text;
    if (html) chip.html = html;
    if (quote) chip.quote = quote;
    const frac = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, Math.round(v * 1000) / 1000)) : undefined);
    const x = frac(r.x);
    const y = frac(r.y);
    if (x !== undefined && y !== undefined) {
      chip.x = x;
      chip.y = y;
    }
    if (chip.kind === "text" && !chip.quote) throw new PageError("bad_request", 400, "chip quote");
    if (chip.kind === "item") {
      // A kind's own anchor (a cell, an item, a block, a moment): its key, a label, a detail for the agent, its data to re-find it.
      const key = str(r.key, 300);
      if (!key) throw new PageError("bad_request", 400, "chip key");
      chip.key = key;
      chip.label = str(r.label, 120) || key;
      const detail = str(r.detail, 2000);
      if (detail) chip.detail = detail;
      if (r.data && typeof r.data === "object" && !Array.isArray(r.data)) {
        const json = JSON.stringify(r.data);
        if (json.length > 2000) throw new PageError("bad_request", 400, "chip data: at most 2000 characters");
        chip.data = structuredClone(r.data as Record<string, unknown>);
      }
    }
    return chip;
  });
}

type Target = { sessions: string[]; hint?: string; source?: string };

/** The built-in agent a page's new conversation starts with (docs/pages.md#the-conversation). */
export const PAGE_EDITOR: AgentRef = { app: SPACE_APP, agent: PAGE_EDITOR_NAME };

export type ConversationsOptions = { store: Store; config: Config; space: Space | null; retryMs?: number; editor?: AgentRef; publish?: string };

export class Conversations {
  private readonly store: Store;
  private readonly config: Config;
  private readonly space: Space | null;
  private readonly retryMs: number;
  private readonly editorRef: AgentRef;
  private readonly publish: string;
  private readonly subs = new Map<string, Set<(ev: LiveEvent) => void>>();
  /** Runs being read now, by message id, so a message is never read twice. */
  private readonly reading = new Set<number>();
  /** Every read in flight, for tests and shutdown. */
  readonly pending = new Set<Promise<void>>();

  constructor(opts: ConversationsOptions) {
    this.store = opts.store;
    this.config = opts.config;
    this.space = opts.space;
    this.retryMs = opts.retryMs ?? 1500;
    this.editorRef = opts.editor ?? PAGE_EDITOR;
    this.publish = opts.publish ?? PUBLISH_COMMAND;
    this.store.onChange((name) => this.onSiteChange(name));
  }

  get available(): boolean {
    return this.space !== null;
  }

  subscribe(site: string, fn: (ev: LiveEvent) => void): () => void {
    let set = this.subs.get(site);
    if (!set) this.subs.set(site, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size) this.subs.delete(site);
    };
  }

  private emit(site: string, ev: LiveEvent) {
    for (const fn of this.subs.get(site) ?? []) {
      try {
        fn(ev);
      } catch {
        // a closed stream; it unsubscribes itself
      }
    }
  }

  private emitMessage(m: Message) {
    this.emit(m.site, { type: "message", message: messageView(m) });
  }

  /** A new version while a message runs is what that message made. */
  private onSiteChange(name: string) {
    for (const m of this.store.messages(name, 5)) {
      if (m.status !== "running") continue;
      const v = this.store.versionSince(name, m.createdAt);
      if (v !== null && v !== m.version) this.emitMessage(this.store.patchMessage(m.id, { version: v }));
    }
    this.emit(name, { type: "site", name });
  }

  /** Where a message for this page goes: the newest of its origin and its binding. */
  target(name: string): Target {
    const b = this.store.binding(name);
    const o = this.store.latestOrigin(name);
    const fromOrigin = o ? sessionsOf(o.origin) : [];
    if (b && (!fromOrigin.length || fromOrigin.includes(b.session) || o!.createdAt <= b.updatedAt)) {
      return { sessions: [b.session], hint: b.agent, ...(o?.origin.source ? { source: o.origin.source } : {}) };
    }
    if (fromOrigin.length) return { sessions: fromOrigin, ...(o!.origin.spaceAgent ? { hint: o!.origin.spaceAgent } : {}), ...(o!.origin.source ? { source: o!.origin.source } : {}) };
    return { sessions: [] };
  }

  /**
   * A message from the viewer. With `thread` it continues that thread and carries its element again;
   * without it, a message with selections opens a thread on the first one, and one without opens a
   * thread about the whole page. Every thread goes into the same conversation.
   */
  async send(name: string, input: { text: unknown; chips: unknown; thread?: unknown; page?: unknown }): Promise<Message> {
    if (!this.space) throw new PageError("space_unavailable", 503);
    const site = this.store.get(name);
    if (!site) throw new PageError("not_found", 404, name);
    const text = typeof input.text === "string" ? input.text.trim().slice(0, MAX_TEXT) : "";
    let chips = cleanChips(input.chips);
    if (!text && !chips.length) throw new PageError("message_empty");
    let thread: Thread | null = null;
    let opened = false;
    if (input.thread !== undefined && input.thread !== null) {
      const id = Number(input.thread);
      thread = Number.isInteger(id) ? this.store.thread(id) : null;
      if (!thread || thread.site !== name) throw new PageError("not_found", 404, `thread ${String(input.thread)}`);
      const anchor = thread.anchor;
      if (anchor.kind !== "page") chips = [anchor, ...chips.filter((c) => !(c.selector === anchor.selector && c.path === anchor.path && c.quote === anchor.quote))].slice(0, MAX_CHIPS);
      if (thread.resolved) this.emit(name, { type: "thread", thread: threadView((thread = this.store.resolveThread(thread.id, false))) });
    } else if (chips.length) {
      thread = this.store.addThread(name, chips[0]!);
      opened = true;
    } else {
      // No element: a thread about the whole page (`page: true` says so explicitly; it is the same).
      if (!text) throw new PageError("message_empty");
      thread = this.store.addThread(name, { kind: "page", path: "/", selector: "" });
      opened = true;
    }
    let msg: Message;
    try {
      msg = this.store.addMessage(name, { text, chips, base: site.current, thread: thread?.id ?? null });
    } catch (e) {
      if (opened) this.store.deleteThread(thread!.id);
      throw e;
    }
    if (opened) this.emit(name, { type: "thread", thread: threadView(thread!) });
    this.emitMessage(msg);
    let started: { agent: AgentRef; run: RunStream };
    try {
      started = await this.start(site, msg);
    } catch (e) {
      const err = e instanceof PageError ? e : new PageError("chat_failed", 502, (e as Error).message);
      const failed = this.store.finishMessage(msg.id, "failed", err.code, err.detail ?? "");
      this.emitMessage(failed);
      return failed;
    }
    // Stopped before the run had an id to stop: end it now, or it works on with nothing showing it.
    if (this.store.message(msg.id)?.status !== "running") await this.space?.stop(started.agent, started.run.runId).catch((e: Error) => console.error(`[pages] ${name}: ${e.message}`));
    this.read(msg.id, started.agent, started.run);
    return this.store.message(msg.id)!;
  }

  private facts(site: Site, msg: Message): PageFacts {
    const picked = msg.thread === null ? null : this.store.threadBase(msg.thread);
    return { name: site.name, version: site.current, url: siteUrl(this.config, site.name), kind: kindById(site.kind), ...(picked !== null && picked !== site.current ? { picked } : {}) };
  }

  private get editor(): AgentRef {
    return this.editorRef;
  }

  private isEditor(a: AgentRef): boolean {
    return a.app === this.editorRef.app && a.agent === this.editorRef.agent;
  }

  /**
   * Starts the turn of a message. Whether a conversation is free is known only once its chat route has
   * taken the turn, and the message names the folder of the files, so the files are written before that:
   * into a folder made for this message, dropped again when no turn started.
   */
  private async start(site: Site, msg: Message): Promise<{ agent: AgentRef; run: RunStream }> {
    let copy = "";
    let taken = false;
    const files = async () => (copy ||= await exportCopy(this.store, site.name, this.config.workDir, msg.id));
    const chat = async (agent: AgentRef, body: ChatStart) => {
      const run = await this.space!.chat(agent, body);
      taken = true;
      return run;
    };
    try {
      return await this.startWith(site, msg, files, chat);
    } finally {
      if (copy && !taken) await dropCopy(copy);
    }
  }

  private async startWith(site: Site, msg: Message, files: () => Promise<string>, chat: Space["chat"]): Promise<{ agent: AgentRef; run: RunStream }> {
    const target = this.target(site.name);
    let why = "";
    if (target.sessions.length) {
      const owner = await findOwner(this.space!, target.sessions, target.hint).catch((e: Error) => {
        why = e.message;
        return null;
      });
      if (owner) {
        // Changed by hand since: the conversation's own source does not have it.
        const edited = this.store.versions(site.name).some((v) => v.current && v.edited);
        const workDir = this.isEditor(owner.agent) || edited ? await files() : "";
        const message = this.isEditor(owner.agent)
          ? editorMessage(this.facts(site, msg), msg.text, msg.chips, { workDir, publish: this.publish, first: false })
          : continueMessage(this.facts(site, msg), msg.text, msg.chips, {
              ...(target.source ? { source: target.source } : {}),
              publish: this.publish,
              ...(workDir ? { workDir } : {}),
            });
        try {
          const run = await chat(owner.agent, { message, sessionId: owner.session, permissionMode: "bypassPermissions" });
          this.patch(msg.id, { mode: "continued", agent: `${owner.agent.app}/${owner.agent.agent}`, session: owner.session, runId: run.runId });
          if (workDir) this.tidy(site.name, msg.id, owner.session, target.source);
          return { agent: owner.agent, run };
        } catch (e) {
          if (e instanceof SpaceError && e.status === 409) throw new PageError("conversation_busy", 409, e.message);
          why = (e as Error).message;
        }
      }
    }
    // A new conversation with this app's editor, on the page's files.
    const message = editorMessage(this.facts(site, msg), msg.text, msg.chips, { workDir: await files(), publish: this.publish, first: true });
    let run: RunStream;
    try {
      run = await chat(this.editor, { message, permissionMode: "bypassPermissions" });
    } catch (e) {
      if (e instanceof SpaceError && e.status === 409) throw new PageError("conversation_busy", 409, e.message);
      throw new PageError("chat_failed", 502, (e as Error).message);
    }
    this.patch(msg.id, { mode: "new", agent: `${this.editor.app}/${this.editor.agent}`, session: null, runId: run.runId });
    if (why) this.patch(msg.id, { steps: [`(the earlier conversation could not be continued: ${why.slice(0, 200)})`] });
    return { agent: this.editor, run };
  }

  /**
   * The copies of a conversation's earlier messages, once it has a newer one: those that hold nothing
   * unpublished go. Only its own: it has just taken this turn, so no other turn of it is at work in them.
   */
  private tidy(name: string, id: number, session: string, source?: string) {
    const earlier = new Set(this.store.messages(name).filter((m) => m.id !== id && m.session === session).map((m) => m.id));
    const p = tidyCopies(this.store, name, this.config.workDir, earlier, source)
      .catch((e: Error) => console.error(`[pages] ${name}: ${e.message}`))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  private patch(id: number, p: Parameters<Store["patchMessage"]>[1]): Message {
    const m = this.store.patchMessage(id, p);
    this.emitMessage(m);
    return m;
  }

  /** Read a run into its message, attaching again when the stream drops before the run ends; it gives up after tries in a row that brought nothing. */
  private read(id: number, agent: AgentRef, first: RunStream | null) {
    if (this.reading.has(id)) return;
    this.reading.add(id);
    const p = this.consume(id, agent, first).finally(() => {
      this.reading.delete(id);
      this.pending.delete(p);
    });
    this.pending.add(p);
  }

  private async consume(id: number, agent: AgentRef, first: RunStream | null): Promise<void> {
    const seen = new Set<string>();
    let run = first;
    let error = "";
    let status = "";
    let ended = false;
    for (let attempt = 0; attempt < 4 && !ended; attempt++) {
      const m = this.store.message(id);
      if (!m || m.status !== "running" || !m.runId) return;
      if (!run) {
        if (attempt > 0) await Bun.sleep(this.retryMs * attempt);
        try {
          run = await this.space!.attach(agent, m.runId, m.lastSeq);
        } catch (e) {
          if (e instanceof SpaceError && e.status === 404) {
            error = "interrupted";
            break;
          }
          continue;
        }
      }
      try {
        for await (const ev of run.events) {
          const cur = this.store.message(id)!;
          const p = parseEvent(ev.data);
          const patch: Parameters<Store["patchMessage"]>[1] = {};
          if (ev.seq !== null) {
            // The stream moved on: only drops in a row count, not every one of a long turn.
            if (ev.seq > cur.lastSeq) attempt = 0;
            patch.lastSeq = ev.seq;
          }
          if (p.session) {
            if (p.session !== cur.session) patch.session = p.session;
            // Follow-ups continue here; a resumed runtime may report a new id for the same conversation.
            const b = this.store.binding(cur.site);
            if (b?.session !== p.session || b.agent !== `${agent.app}/${agent.agent}`) this.store.bind(cur.site, `${agent.app}/${agent.agent}`, p.session);
          }
          if (p.text) patch.reply = cur.reply ? `${cur.reply}\n\n${p.text}` : p.text;
          if (p.step && !(p.stepId && seen.has(p.stepId))) {
            if (p.stepId) seen.add(p.stepId);
            patch.steps = [...cur.steps, p.step].slice(-MAX_STEPS);
          }
          if (p.result && !cur.reply && !patch.reply) patch.reply = p.result;
          if (p.error) {
            error = p.error;
            status = p.status ?? status;
          }
          if (p.done) ended = true;
          const keys = Object.keys(patch);
          if (keys.length === 1 && keys[0] === "lastSeq") this.store.patchMessage(id, patch);
          else if (keys.length) this.patch(id, patch);
        }
      } catch {
        // the stream broke; attach again below
      }
      run = null;
    }
    const m = this.store.message(id);
    if (!m || m.status !== "running") return;
    const version = this.store.versionSince(m.site, m.createdAt);
    if (version !== null && version !== m.version) this.store.patchMessage(id, { version });
    let done: Message;
    if (ended && !error) done = this.store.finishMessage(id, "done");
    else if (status === "stopped") done = this.store.finishMessage(id, "stopped");
    else if (error === "interrupted") done = this.store.finishMessage(id, "failed", "interrupted");
    else done = this.store.finishMessage(id, "failed", "chat_failed", error || "the event stream closed before the run ended");
    this.emitMessage(done);
  }

  /** At boot: attach again to the runs that were going when the service stopped. */
  resume(): number {
    if (!this.space) {
      for (const m of this.store.runningMessages()) this.store.finishMessage(m.id, "failed", "space_unavailable");
      return 0;
    }
    let n = 0;
    for (const m of this.store.runningMessages()) {
      const agent = m.agent ? parseAgentId(m.agent) : null;
      if (!agent || !m.runId) {
        this.store.finishMessage(m.id, "failed", "interrupted");
        continue;
      }
      this.read(m.id, agent, null);
      n++;
    }
    return n;
  }

  async stop(name: string): Promise<Message | null> {
    const m = this.store.messages(name, 5).find((x) => x.status === "running");
    if (!m) return null;
    const agent = m.agent ? parseAgentId(m.agent) : null;
    if (this.space && agent && m.runId) {
      try {
        await this.space.stop(agent, m.runId);
        return m;
      } catch {
        // the run is gone: close the message here
      }
    }
    const done = this.store.finishMessage(m.id, "stopped");
    this.emitMessage(done);
    return done;
  }

  resolve(name: string, id: number, resolved: boolean): Thread {
    const t = this.store.thread(id);
    if (!t || t.site !== name) throw new PageError("not_found", 404, `thread ${id}`);
    const done = this.store.resolveThread(id, resolved);
    this.emit(name, { type: "thread", thread: threadView(done) });
    return done;
  }

  deleteThread(name: string, id: number): void {
    const t = this.store.thread(id);
    if (!t || t.site !== name) throw new PageError("not_found", 404, `thread ${id}`);
    this.store.deleteThread(id);
    this.emit(name, { type: "thread-gone", id });
  }

  /** What the viewer shows about where messages go. */
  describe(name: string): { mode: "continue" | "new" | "none"; agent: string | null; session: string | null } {
    if (!this.space) return { mode: "none", agent: null, session: null };
    const t = this.target(name);
    if (!t.sessions.length) return { mode: "new", agent: `${this.editor.app}/${this.editor.agent}`, session: null };
    return { mode: "continue", agent: t.hint ?? null, session: t.sessions[0]! };
  }
}
