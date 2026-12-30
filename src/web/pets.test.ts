import { expect, test } from "bun:test";
import { join } from "node:path";
import { BUILTIN } from "./Pet.tsx";
import * as claude from "./pets/claude.ts";
import * as dog from "./pets/dog.ts";

const SHEETS = { claude, dog };

test("every pet has its model here", () => expect(Object.keys(BUILTIN)).toEqual(Object.keys(SHEETS)));

test.each(Object.entries(SHEETS))("the sprite of %s says what its model renders", async (pet, { COLS, ROWS }) => {
  const sprite = BUILTIN[pet]!.sprite;
  // The model's ANIMS is a Python dict of plain literals, which is also JSON.
  const py = await Bun.file(join(import.meta.dir, `pets/${pet}.py`)).text();
  const anims = JSON.parse(/^ANIMS = (\{[\s\S]*?\n\})/m.exec(py)![1]!.replace(/,(\s*\})/g, "$1")) as Record<string, { row: number; frames: number; ms: number }>;
  expect(Object.fromEntries(Object.entries(sprite.anims).map(([name, a]) => [name, { row: a.row, frames: a.frames, ms: a.ms }]))).toEqual(anims);
  expect([sprite.columns, sprite.rows]).toEqual([COLS, ROWS]);
  for (const a of Object.values(anims)) expect(a.frames).toBeLessThanOrEqual(COLS);
  // The walk is drawn for this width and the panel's speed.
  expect(py).toContain(`WIDTH_PX, SPEED = ${sprite.width}, 55`);
  for (const [name] of sprite.rests) expect(sprite.anims[name]).toBeDefined();
  expect(sprite.anims[sprite.right]).toBeDefined();
  expect(sprite.anims[sprite.click!]).toBeDefined();
  // The Space's mood (docs/app-spec.md#space-mood) names only animations the sheet has.
  for (const name of [...Object.values(sprite.moods!.rest), ...Object.values(sprite.moods!.once ?? {})]) expect(sprite.anims[name]).toBeDefined();
});

test("the iPhone pet plays the sheet as the web does", async () => {
  // mobile/ios/AISpace/Shared/PetRules.swift holds the same table for the iPhone client.
  const swift = await Bun.file(join(import.meta.dir, "../../mobile/ios/AISpace/Shared/PetRules.swift")).text();
  const sprite = BUILTIN.claude!.sprite;
  const anims: Record<string, { row: number; frames: number; ms: number; pause?: number }> = {};
  for (const m of swift.matchAll(/"(\w+)": PetAnimation\(row: (\d+), frames: (\d+), ms: (\d+)(?:, pause: (\d+))?\)/g)) {
    anims[m[1]!] = { row: Number(m[2]), frames: Number(m[3]), ms: Number(m[4]), ...(m[5] ? { pause: Number(m[5]) } : {}) };
  }
  expect(anims).toEqual(sprite.anims);
  expect(swift).toContain(`columns: ${sprite.columns}, rows: ${sprite.rows}, width: ${sprite.width}, speed: 55`);
  expect(swift).toContain(`rests: [${sprite.rests.map(([name, w]) => `("${name}", ${w})`).join(", ")}]`);
  const dict = (rec: Record<string, string>) => `[${Object.entries(rec).map(([k, v]) => `"${k}": "${v}"`).join(", ")}]`;
  expect(swift).toContain(`moodRests: ${dict(sprite.moods!.rest)}`);
  expect(swift).toContain(`moodOnce: ${dict(sprite.moods!.once!)}`);
});

test("the Android pet plays the sheet as the web does", async () => {
  // mobile/android/.../core/PetRules.kt holds the same table for the Android client, with its own copy of the sheet.
  const android = join(import.meta.dir, "../../mobile/android/app/src/main");
  const kotlin = await Bun.file(join(android, "java/dev/aispace/android/core/PetRules.kt")).text();
  const sprite = BUILTIN.claude!.sprite;
  const anims: Record<string, { row: number; frames: number; ms: number; pause?: number }> = {};
  for (const m of kotlin.matchAll(/"(\w+)" to PetAnimation\(row = (\d+), frames = (\d+), ms = (\d+)(?:, pause = (\d+))?\)/g)) {
    anims[m[1]!] = { row: Number(m[2]), frames: Number(m[3]), ms: Number(m[4]), ...(m[5] ? { pause: Number(m[5]) } : {}) };
  }
  expect(anims).toEqual(sprite.anims);
  const real = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n));
  expect(kotlin).toContain(`columns = ${sprite.columns}, rows = ${sprite.rows}, width = ${real(sprite.width)}, speed = 55.0`);
  expect(kotlin).toContain(`rests = listOf(${sprite.rests.map(([name, w]) => `"${name}" to ${real(w)}`).join(", ")})`);
  const map = (rec: Record<string, string>) => `mapOf(${Object.entries(rec).map(([k, v]) => `"${k}" to "${v}"`).join(", ")})`;
  expect(kotlin).toContain(`moodRests = ${map(sprite.moods!.rest)}`);
  expect(kotlin).toContain(`moodOnce = ${map(sprite.moods!.once!)}`);
  const copy = new Uint8Array(await Bun.file(join(android, "assets/pet-claude.webp")).arrayBuffer());
  const sheet = new Uint8Array(await Bun.file(join(import.meta.dir, "public/pet-claude.webp")).arrayBuffer());
  expect(Bun.hash(copy)).toBe(Bun.hash(sheet));
});

test.each(Object.entries(SHEETS))("the sheet of %s is a WebP of the grid's size", async (pet, { CELL_H, CELL_W, COLS, ROWS }) => {
  const bytes = new Uint8Array(await Bun.file(join(import.meta.dir, `public/pet-${pet}.webp`)).arrayBuffer());
  const text = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));
  expect([text(0, 4), text(8, 12)]).toEqual(["RIFF", "WEBP"]);
  // An extended (VP8X) file, as one with alpha is, carries the canvas size minus one in 24-bit fields.
  expect(text(12, 16)).toBe("VP8X");
  const u24 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);
  expect([u24(24) + 1, u24(27) + 1]).toEqual([CELL_W * COLS, CELL_H * ROWS]);
});
