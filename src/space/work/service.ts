import type { PeerConversations } from "../conversations/peers.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { ConversationView } from "../conversations/types.ts";
import { type Decoder, array, decodeValue, fieldsOrNull, lenient, object, optional, string } from "../decode.ts";
import type { WidgetView } from "../panel/widgets.ts";
import type { PeerHub } from "../peers/hub.ts";
import { type Asks, type WorkAnswer, WorkError } from "./asks.ts";
import { workGlance, workList, workTask } from "./list.ts";
import type { AskedRequest, WorkAnswered, WorkDetail, WorkGlance, WorkList, WorkRefusal } from "./types.ts";

/**
 * The work on this machine and its peers (docs/work.md): the list, what one conversation asks, and the person's
 * answer, given on the machine that runs the work. An answer for a machine that is away is refused and not kept.
 */

const TIMEOUT_MS = 8_000;
/** How old a peer's last word may be for it to count as there; older, it is asked again first. */
const FRESH_MS = 12_000;
/** How long that look may take. */
const LOOK_MS = 4_000;
/** The rows of the widget. */
const WIDGET_ITEMS = 8;

const question = object({ id: string, header: string, question: string, options: array(object({ label: string, description: string })), multiSelect: (r: unknown) => r === true });
const request: Decoder<AskedRequest> = object({
  run: string,
  id: string,
  tool: string,
  title: string,
  body: optional(string),
  detail: string,
  zh: optional(object({ title: string, detail: optional(string) })),
  questions: optional(array(question)),
  who: optional(string),
  atComputer: optional((): true => true),
  scopes: (raw: unknown, path: string) => optional(array(string))(raw, path)?.filter((s) => s === "session" || s === "always"),
  shown: string,
});
const askedAnswer = object({ requests: array(lenient(request)) });
const REFUSALS: readonly string[] = ["none", "changed", "gone"] satisfies WorkRefusal[];

export type WorkOptions = {
  /** What this Space calls itself (`SPACE_NAME`). */
  name: string;
  conversations: Pick<ConversationService, "list" | "local" | "outside">;
  asks: Asks;
  peers?: Pick<PeerConversations, "read" | "refresh">;
  hub?: Pick<PeerHub, "get">;
  timeoutMs?: number;
  lookMs?: number;
  now?: () => number;
};

export class WorkService {
  constructor(private readonly opts: WorkOptions) {}

  private at() {
    return { here: this.opts.name, now: (this.opts.now ?? Date.now)() };
  }

  list(): WorkList {
    return workList(this.opts.conversations.list(), this.at());
  }

  glance(): WorkGlance {
    return workGlance(this.opts.conversations.list({ glance: true }), this.at().now);
  }

  async detail(id: string): Promise<WorkDetail> {
    const requests = id.includes("/") ? await this.askedThere(id) : this.asks.asked(this.here(id));
    const task = workTask(id, this.opts.conversations.list({ archived: true }), this.at());
    if (!task) throw new WorkError(404, "none", "no such conversation");
    return { ok: true, task, requests };
  }

  async answer(id: string, a: WorkAnswer): Promise<WorkAnswered> {
    if (!id.includes("/")) return this.asks.answer(this.here(id), a);
    const body = await this.there(id, "answer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(a) });
    // Its list says so at once, not with the next look.
    void this.opts.peers?.refresh(id.slice(0, id.indexOf("/")));
    return { ok: true, ...(body.again === true ? { again: true as const } : {}), ...(typeof body.said === "boolean" ? { said: body.said } : {}) };
  }

  /** The card of what waits, for a dashboard and the panel (docs/work.md#the-reading). */
  widget(): WidgetView {
    const { waiting } = this.list();
    return {
      id: WORK_WIDGET.id, app: "space", name: "work", title: "Waiting for you", i18n: { zh: { title: "等你处理" } }, icon: "⏳", link: "/#/work", kind: "items", size: WORK_WIDGET.size, refreshMs: 60_000, ok: true,
      items: waiting.slice(0, WIDGET_ITEMS).map((w) => ({ text: `${w.title}${w.ask ? ` · ${w.ask.text}` : ""}`, url: w.url, time: w.since })),
    };
  }

  // ------------------------------------------------------------------ this machine's, for a hub

  /** What a conversation of this machine asks; `shared`: whether the channel that asks may see it. */
  asked(id: string, shared: (c: ConversationView) => boolean): AskedRequest[] {
    return this.asks.asked(this.here(id, shared));
  }

  answerHere(id: string, a: WorkAnswer, shared: (c: ConversationView) => boolean): Promise<WorkAnswered> {
    return this.asks.answer(this.here(id, shared), a);
  }

  // ------------------------------------------------------------------ internals

  private get asks() {
    return this.opts.asks;
  }

  private here(id: string, shared: (c: ConversationView) => boolean = () => true): ConversationView {
    const { conversations } = this.opts, local = conversations.local();
    const c = local.find((x) => x.id === id && shared(x)) ?? conversations.outside(local).find((x) => x.id === id);
    if (!c) throw new WorkError(404, "none", "no such conversation");
    return c;
  }

  private async askedThere(id: string): Promise<AskedRequest[]> {
    const { requests } = decodeValue(await this.there(id, "asks", {}), askedAnswer, "what is asked");
    if (requests.some((r) => r === undefined)) throw new WorkError(501, "old", "that machine asks something this ai-space cannot show; open the conversation");
    return requests as AskedRequest[];
  }

  /** Ask the machine a conversation is on. Refused before anything is sent when that machine is away. */
  private async there(id: string, path: "asks" | "answer", init: { method?: string; headers?: Record<string, string>; body?: string }): Promise<Record<string, unknown>> {
    const slash = id.indexOf("/"), name = id.slice(0, slash);
    const { hub, peers } = this.opts;
    const client = hub?.get(name);
    if (!client || !peers) throw new WorkError(404, "none", `unknown machine: ${name}`);
    const fresh = () => {
      const m = peers.read().machines.find((x) => x.name === name);
      return m?.online === true && this.at().now - (m.heardAt ?? 0) < FRESH_MS;
    };
    // A person waits for this: a machine that says nothing for so long is not there for them.
    if (!client.knownDown() && !fresh()) await Promise.race([peers.refresh(name), Bun.sleep(this.opts.lookMs ?? LOOK_MS)]);
    if (client.knownDown() || !fresh()) throw new WorkError(503, "offline", `${name} does not answer; nothing was sent, and nothing is kept for later`);
    let r: Response;
    try {
      r = await client.request(`/api/peer/conversations/${encodeURIComponent(id.slice(slash + 1))}/${path}`, { ...init, signal: AbortSignal.timeout(this.opts.timeoutMs ?? TIMEOUT_MS) });
    } catch (e) {
      const why = e instanceof Error ? e.message.slice(0, 200) : String(e);
      if (path === "asks") throw new WorkError(503, "offline", `${name} does not answer: ${why}`);
      throw new WorkError(504, "unsure", `the connection to ${name} broke before its reply came; the answer may have arrived. The same answer again is safe`);
    }
    const body = fieldsOrNull(await r.json().catch(() => null));
    if (r.ok && body) return body;
    const error = typeof body?.error === "string" ? body.error : `${name}: HTTP ${r.status}`;
    if (typeof body?.code === "string" && REFUSALS.includes(body.code)) throw new WorkError(r.status, body.code as WorkRefusal, error);
    // Over HTTPS a route it lacks is a bare 404; over a connection it is a 403 that says so (conversations/peers.ts).
    if (r.status === 404 || (r.status === 403 && error.includes("is not available over a connection"))) throw new WorkError(501, "old", `${name} runs an older ai-space; answer in the conversation, or update it`);
    // Its Server or what stands before it broke while the answer was there.
    if (path === "answer" && (r.ok || r.status >= 500)) throw new WorkError(504, "unsure", `${name} did not say what became of the answer (${error}). The same answer again is safe`);
    throw new WorkError(r.status, "offline", error);
  }
}

/** The widget as the dashboards offer it. */
export const WORK_WIDGET = { id: "space/work", size: "2x1" } as const;
