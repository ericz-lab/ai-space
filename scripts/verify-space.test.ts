// `bun test` skips dot-folders, so the verify-space skill's tests under `.claude/` would never
// run in `bun run check` or CI. Importing the file here puts them in the ordinary run.
import "../.claude/skills/verify-space/control-space.test.ts";
