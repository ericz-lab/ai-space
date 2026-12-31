import { CHAT_IMAGE_TYPES, MAX_CHAT_IMAGES, MAX_CHAT_IMAGES_BYTES, MAX_CHAT_IMAGE_BYTES, parseChatImages, type ChatImage, type SentImage } from "../space/agents/images.ts";
import type { useLang } from "./i18n.ts";
export type { ChatImage };
/** A picture of a message: its bytes where this page sent it, else the name its transcript gives it. */
export type TurnImage = ChatImage | SentImage;
export const imageURL = (image: ChatImage) => `data:${image.mediaType};base64,${image.data}`;

/** A file that did not become a picture of the message, and why: no picture this browser reads, one too many, or too much together. */
export type LeftOut = { name: string; why: "kind" | "many" | "size" };

/** The long side of a picture made smaller, as the native clients have it: more than a model looks at. */
const LONG_SIDE = 2048;

/** The picture as a JPEG of at most `max` bytes, on white; null when the browser cannot draw the file. It draws what the Space does not take as well (an iPhone's HEIC in Safari). */
async function smaller(file: Blob, max: number): Promise<Blob | null> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, LONG_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const draw = canvas.getContext("2d");
    if (!draw) return null;
    draw.fillStyle = "#fff";
    draw.fillRect(0, 0, canvas.width, canvas.height);
    draw.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.88, 0.72, 0.56, 0.4]) {
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", quality));
      if (blob && blob.size <= max) return blob;
    }
    return null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const base64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

const nameOf = (file: File) => file.name.slice(0, 190) || "image.png";
const bytesOf = (image: ChatImage) => (image.data.length * 3) / 4;

/** The file as a picture the Space takes, null when it is none (its content is checked as the Space checks it). */
async function pictureOf(blob: Blob, name: string): Promise<ChatImage | null> {
  try {
    return parseChatImages([{ name, mediaType: blob.type, data: await base64(blob) }])[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * The pictures among `files` that go with the message beside `current` ones: one the Space would
 * not take as it is is made smaller first. Each file stands for itself: what cannot go is named in
 * `left`, and the others still do. One after another, since a phone's photo takes much memory open.
 */
export async function addChatImages(files: File[], current: ChatImage[], { max = MAX_CHAT_IMAGE_BYTES, shrink = smaller } = {}): Promise<{ added: ChatImage[]; left: LeftOut[] }> {
  const added: ChatImage[] = [];
  const left: LeftOut[] = [];
  let room = MAX_CHAT_IMAGES_BYTES - current.reduce((n, im) => n + bytesOf(im), 0);
  for (const file of files) {
    const name = nameOf(file);
    if (current.length + added.length >= MAX_CHAT_IMAGES) {
      left.push({ name, why: "many" });
      continue;
    }
    const asJpeg = async () => {
      const blob = await shrink(file, max);
      return blob && pictureOf(blob, `${name.replace(/\.[^.]*$/, "")}.jpg`);
    };
    const whole = CHAT_IMAGE_TYPES.includes(file.type) && file.size <= max ? await pictureOf(file, name) : null;
    const image = whole && bytesOf(whole) <= room ? whole : await asJpeg();
    if (image && bytesOf(image) <= room) {
      added.push(image);
      room -= bytesOf(image);
    } else left.push({ name, why: image || whole ? "size" : "kind" });
  }
  return { added, left };
}

/** What did not go with the message, in words; "" when everything did. */
export function leftWords(left: LeftOut[], t: ReturnType<typeof useLang>["t"]): string {
  const of = (why: LeftOut["why"]) => left.filter((x) => x.why === why).map((x) => x.name).join(t("chat.imageLeft.and"));
  return (["kind", "many", "size"] as const).flatMap((why) => (of(why) ? [t(`chat.imageLeft.${why}`, { names: of(why) })] : [])).join(" ");
}

/** Where a picture the person sent earlier is served from: its session's image route. */
export const sentImageURL = (base: string, sid: string, id: string) => `${base}/sessions/${encodeURIComponent(sid)}/image?sent=${encodeURIComponent(id)}`;

/** Pictures to send again: those this page only knows by name are read first. */
export const wholeImages = (images: TurnImage[], at: ((id: string) => string) | null): Promise<ChatImage[]> =>
  Promise.all(images.map(async (image, i) => {
    if ("data" in image) return image;
    const r = at && (await fetch(at(image.id)));
    if (!r?.ok) throw new Error(`picture ${i + 1}: ${r ? `HTTP ${r.status}` : "not here"}`);
    const name = `image-${i + 1}.${image.mediaType.split("/")[1]}`;
    const whole = await pictureOf(new Blob([await r.arrayBuffer()], { type: image.mediaType }), name);
    if (!whole) throw new Error(`picture ${i + 1}: not a picture`);
    return whole;
  }));
