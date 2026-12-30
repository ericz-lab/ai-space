import { createHash } from "node:crypto";
import { type Fields, decodeValue, fieldsOrNull, isFields, lenient, object, optional, string } from "../decode.ts";
import { FeishuSocket } from "./feishu-socket.ts";
import { type Connection, type Incoming, type Messenger, SendLater } from "./types.ts";

/**
 * Feishu behind the `Messenger` interface: its events read as messages, and Markdown sent as rich text through its open
 * API. Everything that knows Feishu is in the `feishu*.ts` files.
 */

export type FeishuConfig = { appId: string; appSecret: string; api: string; accounts: string };

export const APP_ID = /^cli_[0-9a-zA-Z]{8,40}$/;
const API = "https://open.feishu.cn";
const ACCOUNTS = "https://accounts.feishu.cn";

/** What the environment says; undefined until both the id and the secret are there. */
export function feishuConfig(env: Record<string, string | undefined>): FeishuConfig | undefined {
  const appId = env.SPACE_FEISHU_APP_ID?.trim(), appSecret = env.SPACE_FEISHU_APP_SECRET?.trim();
  if (!appId || !appSecret) return undefined;
  const base = (v: string | undefined, fallback: string) => (v?.trim() || fallback).replace(/\/+$/, "");
  return { appId, appSecret, api: base(env.SPACE_FEISHU_API, API), accounts: base(env.SPACE_FEISHU_ACCOUNTS, ACCOUNTS) };
}

const CALL_MS = 15_000;
const TRIES = 5;
/** Too many requests: the app's, or this chat's. */
const LIMITED = new Set([99991400, 230020]);
/** A request that never left: what it carried did not arrive. */
const UNSENT = new Set(["ECONNREFUSED", "ENOTFOUND"]);
/** A token that is over or was taken back. */
const STALE = new Set([99991661, 99991663, 99991664, 99991668, 99991671, 99991677]);

export class Feishu implements Messenger {
  readonly platform = "feishu" as const;
  /** A rich text message takes 30 KB; a Chinese character is three bytes, and JSON escapes some. */
  readonly maxText = 4000;
  /** Feishu knows a `uuid` for an hour. */
  readonly onceMs = 55 * 60_000;
  private now: Connection = { state: "connecting" };
  private socket: FeishuSocket | undefined;
  private token: { value: string; until: number } | undefined;
  /** One request at a time, so an answer's parts arrive in order. */
  private line: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(private readonly o: FeishuConfig & { waitMs?: number; socket?: { joinMs?: number; refusedMs?: number }; log?: (line: string) => void }) {}

  connection(): Connection {
    return this.now;
  }

  start(on: { message: (m: Incoming) => void; changed: () => void }): void {
    this.stopped = false;
    this.socket = new FeishuSocket({
      ...this.o.socket, appId: this.o.appId, appSecret: this.o.appSecret, api: this.o.api, ...(this.o.log ? { log: this.o.log } : {}),
      onEvent: (event) => {
        const m = incomingOf(event, this.o.appId);
        if (m) on.message(m);
      },
      onState: (c) => {
        this.now = c;
        on.changed();
      },
    });
    this.socket.start();
  }

  stop(): void {
    this.stopped = true;
    this.socket?.stop();
  }

  send(user: string, markdown: string, key: string): Promise<void> {
    const sent = this.line.then(() => this.sendNow(user, markdown, key));
    this.line = sent.catch(() => {});
    return sent;
  }

  private async sendNow(user: string, markdown: string, key: string): Promise<void> {
    const id = createHash("sha256").update(key).digest("hex").slice(0, 40);
    const md = plainMarkdown(markdown);
    try {
      await this.post(user, "post", { zh_cn: { content: [[{ tag: "md", text: md }]] } }, `${id}-p`);
    } catch (e) {
      // Formatting Feishu does not take must not lose the answer.
      if (!(e instanceof FeishuError) || !e.format) throw e;
      await this.post(user, "text", { text: md }, `${id}-t`);
    }
  }

  private async post(user: string, type: "post" | "text", content: unknown, uuid: string): Promise<void> {
    let renewed = false, unsure = false;
    for (let n = 1; ; n++) {
      if (this.stopped) throw new SendLater("stopped", unsure);
      let token: string;
      try {
        token = await this.bearer();
      } catch (e) {
        if (!(e instanceof TokenError) || !e.passing || n >= TRIES) throw new SendLater((e as Error).message, unsure);
        await this.wait(n);
        continue;
      }
      let r: Response, a: Fields;
      try {
        r = await fetch(`${this.o.api}/open-apis/im/v1/messages?receive_id_type=open_id`, {
          method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ receive_id: user, msg_type: type, content: JSON.stringify(content), uuid }), signal: AbortSignal.timeout(CALL_MS),
        });
        a = fieldsOrNull(await r.json().catch(() => null)) ?? {};
      } catch (e) {
        // Not known whether it arrived; the same uuid keeps it from being sent twice.
        unsure ||= !UNSENT.has(String((e as { code?: unknown }).code));
        if (n >= TRIES) throw new SendLater((e as Error).message, unsure);
        await this.wait(n);
        continue;
      }
      const code = typeof a.code === "number" ? a.code : -1;
      if (r.ok && code === 0) return;
      if ((r.status === 401 || STALE.has(code)) && !renewed) {
        renewed = true;
        this.token = undefined;
        continue;
      }
      const why = `${typeof a.msg === "string" ? a.msg : `HTTP ${r.status}`} (${code})`;
      if (r.status === 429 || r.status >= 500 || LIMITED.has(code)) {
        unsure ||= r.status >= 500;
        if (n >= TRIES) throw new SendLater(why, unsure);
        await this.wait(n, Number(r.headers.get("x-ogw-ratelimit-reset")) || undefined);
        continue;
      }
      if (r.status === 401 || STALE.has(code)) throw new SendLater(why, unsure);
      throw new FeishuError(why, r.status === 400);
    }
  }

  private async bearer(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const r = await fetch(`${this.o.accounts}/oauth/v3/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "client_credentials", client_id: this.o.appId, client_secret: this.o.appSecret }).toString(), signal: AbortSignal.timeout(CALL_MS) }).catch((e: Error) => { throw new TokenError(e.message, true); });
    const a = fieldsOrNull(await r.json().catch(() => null)) ?? {};
    if (typeof a.access_token !== "string" || !a.access_token || (a.code !== undefined && a.code !== 0)) throw new TokenError(`no access token: ${typeof a.error_description === "string" ? a.error_description : `HTTP ${r.status}`}`, r.status === 429 || r.status >= 500);
    const seconds = typeof a.expires_in === "number" ? a.expires_in : 0;
    this.token = { value: a.access_token, until: Date.now() + Math.max(0, seconds - 300) * 1000 };
    return a.access_token;
  }

  private wait(n: number, seconds?: number): Promise<void> {
    const base = this.o.waitMs ?? 1000;
    return Bun.sleep(seconds !== undefined ? Math.min(seconds, 60) * base : base * 2 ** (n - 1));
  }
}

/** `format`: Feishu read the request and did not take what is in it. */
class FeishuError extends Error {
  constructor(message: string, readonly format = false) {
    super(message);
  }
}

/** `passing`: Feishu could not be asked, as opposed to not taking the app's id and secret. */
class TokenError extends Error {
  constructor(message: string, readonly passing: boolean) {
    super(message);
  }
}

/** Markdown without what Feishu would do more with than show: a mention that rings for everyone, a picture it does not have. */
export const plainMarkdown = (s: string): string => s.replace(/<(?=\s*\/?\s*at\b)/gi, "＜").replace(/!\[([^\]]*)\]\(/g, "[$1](");

// ---------------------------------------------------------------- events

const received = object({
  header: object({ event_type: string, app_id: string, tenant_key: lenient(string) }),
  event: object({
    sender: object({ sender_id: object({ open_id: string }), sender_type: string, tenant_key: lenient(string) }),
    message: object({ message_id: string, chat_type: string, message_type: string, content: lenient(string), mentions: optional(lenient((r: unknown) => (Array.isArray(r) ? r.filter(isFields) : []))) }),
  }),
});
const kind = object({ header: object({ event_type: string }) });

/** An event as a message; undefined for one that is none, or that is another app's. */
export function incomingOf(event: unknown, appId: string): Incoming | undefined {
  try {
    if (decodeValue(event, kind, "event").header.event_type !== "im.message.receive_v1") return undefined;
    const { header, event: e } = decodeValue(event, received, "event");
    if (header.app_id !== appId || !e.sender.sender_id.open_id || !e.message.message_id) return undefined;
    return {
      id: e.message.message_id, user: e.sender.sender_id.open_id, tenant: e.sender.tenant_key || header.tenant_key || "",
      direct: e.message.chat_type === "p2p", person: e.sender.sender_type === "user", text: textOf(e.message.message_type, e.message.content ?? "", e.message.mentions ?? []),
    };
  } catch {
    // Not a shape this knows. Sent again it would be the same.
    return undefined;
  }
}

function textOf(type: string, content: string, mentions: Fields[]): string | null {
  let c: Fields | null;
  try {
    c = fieldsOrNull(JSON.parse(content));
  } catch {
    return null;
  }
  if (!c) return null;
  if (type === "text") {
    if (typeof c.text !== "string") return null;
    return mentions.reduce<string>((t, m) => (typeof m.key === "string" && m.key && typeof m.name === "string" ? t.replaceAll(m.key, `@${m.name}`) : t), c.text);
  }
  if (type !== "post" || !Array.isArray(c.content)) return null;
  const lines = c.content.map((line: unknown) => (Array.isArray(line) ? line.map(nodeText).join("") : ""));
  return [typeof c.title === "string" ? c.title : "", ...lines].join("\n").trim() || null;
}

/** One piece of a rich text message. */
function nodeText(n: unknown): string {
  if (!isFields(n)) return "";
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  switch (n.tag) {
    case "a": return s(n.href) && s(n.href) !== s(n.text) ? `${s(n.text)} (${s(n.href)})` : s(n.text);
    case "at": return `@${s(n.user_name)}`;
    case "img": case "media": return "[picture]";
    case "code_block": return `\n\`\`\`${s(n.language).toLowerCase()}\n${s(n.text)}\n\`\`\`\n`;
    default: return s(n.text);
  }
}
