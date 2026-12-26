import { APP_PATTERN } from "../model/types.ts";
import { type Handler, error, json } from "../http.ts";
import type { ChatStore } from "./store.ts";
import type { KeptChat, KeptMessage } from "./types.ts";

/**
 * What a person asked in an app's own chat, read back in the panel (docs/chat.md#reading-them-back):
 * an app that gave its chat up for ai-space's conversations has no page for them any more. The
 * owner's alone, and nothing here writes.
 *
 *   GET /api/panel/chats?app=              { chats }: the app's threads of every scope that hold a message, newest first
 *   GET /api/panel/chats/:id?app=          { chat, messages }
 *   GET /api/panel/chats/images/:id?app=   the bytes of an image in one
 */

/** The most a list gives; the panel shows no more than a person would scroll. */
const LIMIT = 500;

export function createKeptChatRoutes(opts: { store: ChatStore; callerApp: (req: Request) => Promise<string | null> }): Record<string, { GET: Handler }> {
  const { store } = opts;
  const owner = (h: (app: string, id: number) => Response | Promise<Response>): { GET: Handler } => ({
    GET: async (req) => {
      if ((await opts.callerApp(req)) !== null) return error(403, "an app's earlier chats are the owner's to read here");
      const app = new URL(req.url).searchParams.get("app") ?? "";
      return APP_PATTERN.test(app) ? h(app, Number(req.params.id)) : error(400, "app is required");
    },
  });
  return {
    "/api/panel/chats": owner((app) => json({ ok: true, chats: store.keptChats(app, LIMIT) })),
    "/api/panel/chats/:id": owner((app, id) => {
      const chat = Number.isInteger(id) ? store.getThread(app, id) : undefined;
      if (!chat) return error(404, "unknown chat");
      const images = store.listAttachments(chat.id);
      const messages: KeptMessage[] = store.listMessages(chat.id).map((m) => ({
        id: m.id, role: m.role, text: m.content, at: m.createdAt, error: m.error ?? null,
        images: images.filter((a) => a.messageId === m.id).map((a) => ({ name: a.name, url: `/api/panel/chats/images/${a.id}?app=${app}` })),
      }));
      const head: KeptChat = { id: chat.id, title: chat.title, at: chat.updatedAt };
      return json({ ok: true, chat: head, messages });
    }),
    "/api/panel/chats/images/:id": owner(async (app, id) => {
      const a = Number.isInteger(id) ? store.getAttachment(app, id) : undefined;
      const file = a?.path ? Bun.file(a.path) : null;
      if (!a || !file || !(await file.exists())) return error(404, "unknown image");
      return new Response(file, { headers: { "content-type": a.type, "cache-control": "private, max-age=31536000, immutable" } });
    }),
  };
}
