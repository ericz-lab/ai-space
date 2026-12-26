import { join } from "node:path";

/** The page script of the conversations apps start (`/_space/talk.js`, docs/talks.md#on-the-page), bundled from `talk.ts` once; `dev` rebuilds on every request. */
export function buildTalkScript(opts: { dev?: boolean } = {}): () => Promise<string> {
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
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, "talk.ts")], target: "browser", format: "iife", minify: process.env.SPACE_DEV !== "1" });
  if (!result.success) throw new Error(`talk script build failed: ${result.logs.map((l) => l.message).join("; ")}`);
  return result.outputs[0]!.text();
}
