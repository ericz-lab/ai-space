import { expect, test } from "bun:test";
import { Editor } from "./editor.ts";
import { pictureFile, sha256 } from "./picture.ts";

test("the digest without crypto.subtle is SHA-256, at every length around a block", () => {
  for (const n of [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 1000, 70_001]) {
    const data = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) % 256);
    expect(Buffer.from(sha256(data)).toString("hex")).toBe(new Bun.CryptoHasher("sha256").update(data).digest("hex"));
  }
});

test("a picture has the same name on a plain http address, where crypto.subtle is missing", async () => {
  const f = new Blob(["a picture"], { type: "image/png" });
  const name = await pictureFile(f);
  expect(name).toMatch(/^images\/[0-9a-f]{16}\.png$/);
  const { subtle } = crypto;
  Object.defineProperty(crypto, "subtle", { value: undefined, configurable: true });
  try {
    expect(await pictureFile(f)).toBe(name);
  } finally {
    Object.defineProperty(crypto, "subtle", { value: subtle, configurable: true });
  }
});

test("a file that cannot go on the board is named to the person", async () => {
  const errors: string[] = [];
  const board = { ctx: { onError: (text: string) => errors.push(text) }, t: (key: string, vars: { names: string }) => `${key} ${vars.names}` };
  const gone = Object.assign(new File([], "gone.png", { type: "image/png" }), { arrayBuffer: () => Promise.reject(new Error("NotFoundError")) });
  await Editor.prototype.addPictures.call(board as unknown as Editor, [new File(["x"], "photo.heic", { type: "image/heic" }), gone], [0, 0]);
  expect(errors).toEqual(["notAdded photo.heic, gone.png"]);
});
