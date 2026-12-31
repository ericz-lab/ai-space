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

/**
 * This installation's `space harness`, from a checkout or a release archive (its Bun is the one that runs
 * now). It runs in the conversation's directory: Bun would take that project's `.env` and `bunfig.toml`
 * for its own, so both are turned off.
 */
export const spaceHarnessCommand = (): string[] => [process.execPath, "--no-env-file", `--config=${resolve(import.meta.dir, "runtimes", "space-harness.bunfig.toml")}`, ENTRY, "harness"];
