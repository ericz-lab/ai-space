/**
 * The thread's composer (thread-*.html): words, and at most one picture, sent as a follow-up order
 * into the thing (`POST /api/orders { text, id, via, topic, image }`). Pure: what may be sent, the
 * picture's checks, the field's height. The Space refuses a picture without words ("a picture
 * needs the words of the order with it"), so the words are what makes a message sendable.
 */

/** The picture types the composer takes, and the Space's limit for one (orders/types.ts MAX_IMAGE_BYTES). */
export const COMPOSER_TYPES = ["image/png", "image/jpeg"] as const;
export type ComposerImageType = (typeof COMPOSER_TYPES)[number];
export const MAX_COMPOSER_IMAGE = 4 * 1024 * 1024;
/** The Space's longest order (orders/types.ts MAX_ORDER_TEXT). */
export const MAX_COMPOSER_TEXT = 20_000;
/** The field grows with its lines up to this many, then scrolls. */
export const MAX_ROWS = 5;
/** One line's height in the field (thread.css `.as-composer__input`). */
export const LINE_PX = 24;

/** The field's height for the height its text needs: one line at least, MAX_ROWS at most. */
export const fieldHeight = (scrollHeight: number) => Math.min(MAX_ROWS * LINE_PX, Math.max(LINE_PX, scrollHeight));

export type ComposerImage = { name: string; mime: ComposerImageType; bytes: number; data: string };

export type ImageCheck = { ok: true; mime: ComposerImageType } | { ok: false; reason: "type" | "size" };

/** A picture the person chose: PNG or JPEG by its bytes, at most 4 MB. */
export function checkImage(bytes: Uint8Array): ImageCheck {
  if (bytes.byteLength > MAX_COMPOSER_IMAGE) return { ok: false, reason: "size" };
  const at = (i: number, ...b: number[]) => b.every((x, j) => bytes[i + j] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { ok: true, mime: "image/png" };
  if (at(0, 0xff, 0xd8, 0xff)) return { ok: true, mime: "image/jpeg" };
  return { ok: false, reason: "type" };
}

export type ComposerState = { text: string; image: ComposerImage | null; sending: boolean };

/** Why the send button is off, or null when it may send. */
export function sendBlock(s: ComposerState): "empty" | "needs-words" | "sending" | "too-long" | null {
  if (s.sending) return "sending";
  const words = s.text.trim();
  if (!words) return s.image ? "needs-words" : "empty";
  if (words.length > MAX_COMPOSER_TEXT) return "too-long";
  return null;
}

/** Enter sends, Shift+Enter (and an IME's composition) makes a new line. */
export const sendsOnEnter = (e: { key: string; shiftKey: boolean; isComposing?: boolean; altKey?: boolean; metaKey?: boolean; ctrlKey?: boolean }) =>
  e.key === "Enter" && !e.shiftKey && !e.isComposing && !e.altKey;
