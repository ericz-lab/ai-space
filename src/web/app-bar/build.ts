import { join } from "node:path";

/** The system bar's script for app pages (`/_space/bar.js`, docs/app-spec.md#the-system-bar), bundled from `bar.ts` once; `dev` rebuilds on every request. */
export function buildBarScript(opts: { dev?: boolean } = {}): () => Promise<string> {
  let cached: Promise<string> | undefined;
  return () => {
    if (!opts.dev && cached) return cached;
    cached = bundle().catch((e) => {
      cached = undefined;
      throw e;
    });
    return cached;
  };
}

async function bundle(): Promise<string> {
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, "bar.ts")], target: "browser", format: "iife", minify: process.env.SPACE_DEV !== "1" });
  if (!result.success) throw new Error(`bar script build failed: ${result.logs.map((l) => l.message).join("; ")}`);
  return result.outputs[0]!.text();
}
