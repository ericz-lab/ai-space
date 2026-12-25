import type { Database } from "bun:sqlite";
import { DIRECTOR_AGENT, FIXER_AGENT } from "../agents/builtin.ts";
import { TEAM_PERMISSIONS, type TeamPermission } from "../team/store.ts";
import { DEFAULT_POLICY, LEVELS, type Level, type Policy, SWITCH_VALUES, type Scope, type ScopeKind, type SwitchValue } from "./types.ts";

/**
 * What the person set, one row per scope (`permission_policies` in space.db, docs/permissions.md#data);
 * null: as the scope above. A team member's level is its team row's (`team_members.permission`), not
 * this table's: `memberLevel` is the value written there together with this row, and `level` here (plan,
 * which a team row cannot say, or null, "as the scope above") counts only while the team still has it.
 */
export type StoredPolicy = { scope: Scope; policy: Policy; memberLevel: TeamPermission | null; changed: { at: number; by: "settings" | "answer" } | null };

type Row = { kind: ScopeKind; ref: string; level: string | null; member_level: string | null; children: string | null; apps: string | null; machines: string | null; changed_at: number | null; changed_by: string | null };

const known = <const T extends string>(values: readonly T[], v: string | null): T | null => values.find((x) => x === v) ?? null;
const switchValue = (v: string | null): SwitchValue | null => known(SWITCH_VALUES, v);

export const NOTHING: Policy = { level: null, children: null, apps: null, machines: null };

export class PermissionStore {
  constructor(
    private readonly db: Database,
    /** A member's level in the team now, for the rows a new table starts with. */
    memberLevel: (agent: string) => TeamPermission | undefined = () => undefined,
  ) {
    const fresh = !db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'permission_policies'").get();
    db.exec(`
      CREATE TABLE IF NOT EXISTS permission_policies (
        kind         TEXT NOT NULL,
        ref          TEXT NOT NULL,
        level        TEXT,
        member_level TEXT,
        children     TEXT,
        apps         TEXT,
        machines     TEXT,
        changed_at   INTEGER,
        changed_by   TEXT,
        PRIMARY KEY (kind, ref)
      )`);
    if (!fresh) return;
    // The Director is who the person talks to, so it goes with the Space, unless its level was already changed.
    const director = memberLevel(DIRECTOR_AGENT);
    if (director === DEFAULT_POLICY.level) this.put({ scope: { kind: "agent", ref: DIRECTOR_AGENT }, policy: NOTHING, memberLevel: director, changed: null });
    // "Fix this" builds and installs the app the person pointed at, with nobody at the page to ask.
    this.put({ scope: { kind: "agent", ref: FIXER_AGENT }, policy: { ...NOTHING, apps: "allow" }, memberLevel: null, changed: null });
  }

  /** In the order they were first set. */
  all(): StoredPolicy[] {
    return this.db.query<Row, []>("SELECT * FROM permission_policies ORDER BY rowid").all().map(stored);
  }

  get(scope: Scope): StoredPolicy | undefined {
    const row = this.db.query<Row, [string, string]>("SELECT * FROM permission_policies WHERE kind = ? AND ref = ?").get(scope.kind, scope.ref);
    return row ? stored(row) : undefined;
  }

  /** Keep a scope's row; one that sets nothing is dropped. */
  put(p: StoredPolicy): void {
    const { kind, ref } = p.scope;
    const { level, children, apps, machines } = p.policy;
    if (!level && !children && !apps && !machines && !p.memberLevel) {
      this.db.query("DELETE FROM permission_policies WHERE kind = ? AND ref = ?").run(kind, ref);
      return;
    }
    this.db
      .query(`INSERT INTO permission_policies (kind, ref, level, member_level, children, apps, machines, changed_at, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (kind, ref) DO UPDATE SET level = excluded.level, member_level = excluded.member_level, children = excluded.children, apps = excluded.apps,
          machines = excluded.machines, changed_at = excluded.changed_at, changed_by = excluded.changed_by`)
      .run(kind, ref, level, p.memberLevel, children, apps, machines, p.changed?.at ?? null, p.changed?.by ?? null);
  }

  /** All of `fn`'s writes, the team's too (the same database), or none. */
  transaction(fn: () => void): void {
    this.db.transaction(fn)();
  }
}

function stored(r: Row): StoredPolicy {
  const level: Level | null = known(LEVELS, r.level);
  return {
    scope: { kind: r.kind, ref: r.ref },
    policy: { level, children: switchValue(r.children), apps: switchValue(r.apps), machines: switchValue(r.machines) },
    memberLevel: known(TEAM_PERMISSIONS, r.member_level),
    changed: r.changed_at === null ? null : { at: r.changed_at, by: r.changed_by === "answer" ? "answer" : "settings" },
  };
}
