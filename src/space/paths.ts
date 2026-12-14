import { resolve } from "node:path";

/**
 * Where this checkout's parts are, from this file's own place in it. It imports nothing of the
 * Server, so the version, the release builds and the command line read these without loading the
 * services that `config.ts` opens.
 */

/** The checkout root (where `bin/`, `skills/` and `src/` are). */
export const SPACE_ROOT = resolve(import.meta.dir, "..", "..");

/** The shared skills apps reference as `space:<name>`: the checkout's `skills/` directory. */
export const SHARED_SKILLS = resolve(SPACE_ROOT, "skills");

/** The entry point the scheduler's tasks spawn (`bun src/index.ts backup <app>`). */
export const ENTRY = resolve(SPACE_ROOT, "src", "index.ts");
