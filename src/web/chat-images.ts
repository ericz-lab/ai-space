import { CHAT_IMAGE_TYPES, MAX_CHAT_IMAGE_BYTES, parseChatImages, type ChatImage, type SentImage } from "../space/agents/images.ts";
export type { ChatImage };
/** A picture of a message: its bytes where this page sent it, else the name its transcript gives it. */
export type TurnImage = ChatImage | SentImage;
export const imageURL = (image: ChatImage) => `data:${image.mediaType};base64,${image.data}`;

export async function readChatImages(files: File[], current: ChatImage[]): Promise<ChatImage[]> {
  if (current.length + files.length > 4) throw new Error("limit");
  const added = await Promise.all(files.map(async (file) => {
    if (!CHAT_IMAGE_TYPES.includes(file.type) || file.size > MAX_CHAT_IMAGE_BYTES) throw new Error("format");
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]!);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    return { name: file.name.slice(0, 200) || "image.png", mediaType: file.type, data };
  }));
  return parseChatImages([...current, ...added]);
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
    return (await readChatImages([new File([await r.blob()], name, { type: image.mediaType })], []))[0]!;
  }));
