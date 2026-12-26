/**
 * The microphone for an app shown inside the Space (docs/permissions.md#the-microphone): the person's word on each app
 * that ever asked (`app_microphone` in space.db), read by the shell before it lends one. The owner's alone, as every permission.
 */
import type { Database } from "bun:sqlite";
import { bodyFields, oneOf } from "../decode.ts";
import { error, json } from "../http.ts";
import { ownerOnly } from "./api.ts";
import { SWITCH_VALUES, type SwitchValue } from "./types.ts";

/** `app` is the panel's id of it: another machine's app is that machine's (`<peer>/<app>`). */
export type MicGrantsView = { ok: true; apps: { app: string; value: SwitchValue }[] };

export class MicStore {
  constructor(private readonly db: Database) {
    db.exec("CREATE TABLE IF NOT EXISTS app_microphone (app TEXT PRIMARY KEY, value TEXT NOT NULL, changed_at INTEGER NOT NULL)");
  }

  /** In the order they first asked. */
  all(): MicGrantsView["apps"] {
    return this.db
      .query<{ app: string; value: string }, []>("SELECT app, value FROM app_microphone ORDER BY rowid")
      .all()
      .map((r) => ({ app: r.app, value: SWITCH_VALUES.find((v) => v === r.value) ?? "ask" }));
  }

  set(app: string, value: SwitchValue): void {
    this.db.query("INSERT INTO app_microphone (app, value, changed_at) VALUES (?, ?, ?) ON CONFLICT (app) DO UPDATE SET value = excluded.value, changed_at = excluded.changed_at").run(app, value, Date.now());
  }

  /** The app was uninstalled: one of that name installed later asks again. */
  forget(app: string): void {
    this.db.query("DELETE FROM app_microphone WHERE app = ?").run(app);
  }
}

/**
 * GET /api/permissions/microphone                 `MicGrantsView`: the apps that asked, each `allow`, `ask` or `off`
 * PUT /api/permissions/microphone   {app, value}  the person's word on one; answers the view
 */
export function createMicrophoneRoutes({ store, callerApp }: { store: MicStore; callerApp: (req: Request) => Promise<string | null> }) {
  const owner = ownerOnly(callerApp);
  const view = () => json({ ok: true, apps: store.all() } satisfies MicGrantsView);
  return {
    "/api/permissions/microphone": {
      GET: owner(view),
      PUT: owner(async (req) => {
        const body = await bodyFields(req);
        if (typeof body?.app !== "string" || !body.app || body.app.length > 200) return error(400, "the body must be { app, value }");
        store.set(body.app, oneOf(SWITCH_VALUES)(body.value, "value"));
        return view();
      }),
    },
  };
}
