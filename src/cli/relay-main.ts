import { run } from "./main.ts";

/** The `space` command without the panel, for a machine that is only a relay (docs/remote.md#running-a-relay). */
process.exit(await run(Bun.argv.slice(2)));
