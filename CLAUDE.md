Read [AGENTS.md](AGENTS.md) first: work style, repository map, commit format, and validation rules live there. This file only adds the Bun conventions.

Use Bun, not Node.js, for everything:

- `bun <file>`, `bun install`, `bun run <script>`, `bun test` (`bun:test`), `bun build`; never node, ts-node, npm, yarn, pnpm, jest, vitest, webpack, esbuild or vite.
- Servers use `Bun.serve()` (routes, WebSockets, HTML imports that bundle React and CSS, as `src/web/routes.ts` does); not express or ws.
- SQLite is `bun:sqlite`; Postgres is Bun's `SQL` (`src/space/storage/db.ts`); Redis is `Bun.redis`. Not better-sqlite3, pg, postgres.js or ioredis.
- Files go through `Bun.file` / `Bun.write` rather than `node:fs` readFile/writeFile; shell commands through `Bun.$`, not execa.
- Bun loads `.env` itself; do not add dotenv.
- The Bun API docs are in `node_modules/bun-types/docs/`.
