// Build the built-in dog's sprite sheet (bun src/web/pets/dog.ts): Blender renders every frame of every animation from the
// 3D model in dog.py, and ImageMagick lays the frames out in the sheet's grid. Blender 5 and ImageMagick 7
// are needed only to rebuild the sheet; the result is committed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CELL_W = 256;
export const CELL_H = 256;
export const COLS = 12;
export const ROWS = 4;
// Frames are rendered at twice the cell and scaled down, for clean edges.
const RENDER = CELL_W * 2;
const MODEL = join(import.meta.dir, "dog.py");

export type Spec = Record<string, { row: number; frames: number; ms: number }>;

/** The animations the model draws, read from dog.py's ANIMS without starting Blender. */
export async function readSpec(): Promise<Spec> {
  const table = /^ANIMS = (\{[\s\S]*?^\})/m.exec(await Bun.file(MODEL).text())?.[1];
  if (!table) throw new Error("dog.py has no ANIMS table");
  return JSON.parse(table.replace(/,(\s*\})/g, "$1")) as Spec;
}

async function run(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  // Blender exits with 0 after a script error, so its output is searched too.
  if (code !== 0 || /^Traceback/m.test(out + err)) throw new Error(`${cmd[0]} failed: ${(err || out).slice(-2000)}`);
  return out;
}

export async function render(output: string) {
  const temp = await mkdtemp(join(tmpdir(), "space-pet-dog-"));
  try {
    const anims = Object.entries(await readSpec()).sort(([, a], [, b]) => a.row - b.row);
    // One Blender per animation, side by side.
    const strips = await Promise.all(
      anims.map(async ([name, anim]) => {
        await run([process.env.BLENDER ?? "blender", "--background", "--factory-startup", "--python", MODEL, "--", "--out", temp, "--only", name, "--size", String(RENDER)]);
        const cells = Array.from({ length: COLS }, (_, col) => (col < anim.frames ? join(temp, `${name}-${String(col).padStart(2, "0")}.png`) : "xc:none"));
        const strip = join(temp, `row-${anim.row}.png`);
        await run(["magick", "-size", `${RENDER}x${RENDER}`, "-background", "none", ...cells, "-filter", "Lanczos", "-resize", `${CELL_W}x${CELL_H}!`, "+append", `PNG32:${strip}`]);
        return strip;
      }),
    );
    await run(["magick", ...strips, "-background", "none", "-append", "-strip", "-quality", "92", "-define", "webp:alpha-quality=100", "-define", "webp:method=6", output]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const output = join(import.meta.dir, "../public/pet-dog.webp");
  await render(output);
  const i = process.argv.indexOf("--preview");
  if (i > 0 && process.argv[i + 1]) await run(["magick", output, "-background", "#eee9e0", "-alpha", "remove", "-alpha", "off", process.argv[i + 1]!]);
  console.log("src/web/public/pet-dog.webp written");
}
