import { CHAT_IMAGE_TYPES, type SentImage } from "../agents/images.ts";
import { fieldsOrNull } from "../decode.ts";

/**
 * The pictures a person sent, as the runtime's own transcript keeps them (docs/panel.md#agent-chat-images).
 * A history names each by its type and an id made of its bytes, so it stays small, and the page has the
 * bytes from `GET …/sessions/:sid/image?sent=<id>`.
 */
export type KeptImage = { mediaType: string; data: string };

export const sentId = (data: string): string => Bun.hash(data).toString(16).padStart(16, "0");
export const SENT_ID_RE = /^[0-9a-f]{16}$/;
export const namedImage = ({ mediaType, data }: KeptImage): SentImage => ({ id: sentId(data), mediaType });

const kept = (mediaType: unknown, data: unknown): KeptImage[] =>
  typeof mediaType === "string" && CHAT_IMAGE_TYPES.includes(mediaType) && typeof data === "string" && data ? [{ mediaType, data }] : [];

/** The pictures among a message's blocks: Claude Code's `image` with a base64 source, Codex's `input_image` with a `data:` address. */
export function keptImages(content: unknown): KeptImage[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((raw) => {
    const b = fieldsOrNull(raw);
    if (b?.type === "image") {
      const source = fieldsOrNull(b.source);
      return source?.type === "base64" ? kept(source.media_type, source.data) : [];
    }
    if (b?.type === "input_image" && typeof b.image_url === "string") {
      const comma = b.image_url.indexOf(",");
      const type = /^data:([a-z]+\/[a-z]+);base64$/.exec(b.image_url.slice(0, Math.max(0, comma)))?.[1];
      return type ? kept(type, b.image_url.slice(comma + 1)) : [];
    }
    return [];
  });
}

/** A kept picture as the route's answer. Its id is its bytes: it never changes. */
export const sentImage = ({ mediaType, data }: KeptImage): Response =>
  new Response(Buffer.from(data, "base64"), { headers: { "content-type": mediaType, "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff" } });
