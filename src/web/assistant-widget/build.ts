import { join } from "node:path";

/**
 * The assistant's scripts on app pages (`/_space/assistant.js`, the loader, and `/_space/assistant/main.js`,
 * the drawer), bundled with Bun at boot like the feedback button's. A placeholder until the widget lands:
 * the entries are stubs. Cached for the life of the process; `dev` rebuilds on every request.
 */

export type AssistantBundle = { js: string; etag: string };
export type AssistantBundleName = "loader" | "main";

export function buildAssistantScript(opts: { dev?: boolean } = {}): (name: AssistantBundleName) => Promise<AssistantBundle> {
  const cached = new Map<AssistantBundleName, Promise<AssistantBundle>>();
  return (name) => {
    const hit = cached.get(name);
    if (!opts.dev && hit) return hit;
    const built = bundle(name).catch((e) => {
      cached.delete(name);
      throw e;
    });
    cached.set(name, built);
    return built;
  };
}

async function bundle(name: AssistantBundleName): Promise<AssistantBundle> {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, `${name}.ts`)],
    target: "browser",
    format: "iife",
    minify: process.env.SPACE_DEV !== "1",
  });
  if (!result.success) throw new Error(`assistant ${name} script build failed: ${result.logs.map((l) => l.message).join("; ")}`);
  const js = await result.outputs[0]!.text();
  return { js, etag: `"${Bun.hash(js).toString(16)}"` };
}
