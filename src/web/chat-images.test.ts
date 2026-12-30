import { expect, test } from "bun:test";
import { MAX_CHAT_IMAGE_BYTES } from "../space/agents/images.ts";
import { addChatImages, leftWords } from "./chat-images.ts";
import { translate } from "./i18n.ts";

// The browser's file reader, over what Bun has.
class Reader {
  result = "";
  onload = () => {};
  onerror = () => {};
  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then((b) => ((this.result = `data:;base64,${Buffer.from(b).toString("base64")}`), this.onload()));
  }
}
Object.defineProperty(globalThis, "FileReader", { value: Reader, configurable: true });

const MB = 1024 * 1024;
const photo = (name: string, bytes: number, type = "image/jpeg") => {
  const data = new Uint8Array(bytes);
  data.set([0xff, 0xd8, 0xff]);
  return new File([data], name, { type });
};
/** Stands in for the canvas: what is no picture cannot be drawn. */
const shrinkTo = (bytes: number) => async (file: Blob) => (file.type.startsWith("image/") ? new Blob([await photo("", bytes).arrayBuffer()], { type: "image/jpeg" }) : null);

test("a photo over the limit is made smaller, and takes nothing of the others with it", async () => {
  const { added, left } = await addChatImages([photo("a.jpg", MB), photo("IMG_1.JPG", MAX_CHAT_IMAGE_BYTES + 1), photo("b.heic", MB, "image/heic"), new File(["%PDF"], "c.pdf", { type: "application/pdf" })], [], { shrink: shrinkTo(1000) });
  expect(added.map((x) => [x.name, x.mediaType])).toEqual([["a.jpg", "image/jpeg"], ["IMG_1.jpg", "image/jpeg"], ["b.jpg", "image/jpeg"]]);
  expect(left).toEqual([{ name: "c.pdf", why: "kind" }]);
});

test("four at most, and 10 MB together: what does not fit is named", async () => {
  const four = Array.from({ length: 5 }, (_, i) => photo(`${i}.jpg`, 1000));
  const first = await addChatImages(four, [], { shrink: shrinkTo(1000) });
  expect([first.added.length, first.left]).toEqual([4, [{ name: "4.jpg", why: "many" }]]);
  // Three of 4 MB: the third goes smaller; where even that is too much it stays out.
  const big = ["x.jpg", "y.jpg", "z.jpg"].map((n) => photo(n, 4 * MB));
  expect((await addChatImages(big, [], { shrink: shrinkTo(MB) })).added.map((x) => x.name)).toEqual(["x.jpg", "y.jpg", "z.jpg"]);
  expect((await addChatImages(big, [], { shrink: shrinkTo(3 * MB) })).left).toEqual([{ name: "z.jpg", why: "size" }]);
  const said = leftWords([{ name: "c.pdf", why: "kind" }, { name: "4.jpg", why: "many" }, { name: "5.jpg", why: "many" }], (key, vars) => translate("en", key, vars));
  expect(said).toContain("c.pdf");
  expect(said).toContain("4.jpg, 5.jpg");
});
