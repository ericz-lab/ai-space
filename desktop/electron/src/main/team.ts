/**
 * The Director's permission and model (shared/team.ts) on the connected Space: `GET /api/team`,
 * and `PUT /api/team { members: [{ role: "director", permission | model }] }` for one change. A
 * Space without the team route (older, or no Orders) answers 404: the pills are left out. Members'
 * titles in the page's language come from the same answer, for the helper cards. No Electron here.
 */
import type { Lang } from "../shared/i18n.ts";
import { asTeamPatch, teamBody, teamView, type TeamView } from "../shared/team.ts";
import type { Result } from "../shared/types.ts";
import type { SpaceClient } from "./space-client.ts";

const FRESH_MS = 15_000;

type Member = { role?: unknown; title?: unknown; i18n?: unknown };

export class TeamService {
  private last: { at: number; body: unknown } | null = null;

  constructor(
    private readonly client: SpaceClient,
    private readonly now: () => number = Date.now,
  ) {}

  private async read(fresh = false): Promise<Result<unknown | null>> {
    if (!fresh && this.last && this.now() - this.last.at < FRESH_MS) return { ok: true, data: this.last.body };
    const r = await this.client.json<unknown>("GET", "/api/team");
    if (!r.ok) {
      if (r.problem.kind === "gone") {
        this.last = { at: this.now(), body: null };
        return { ok: true, data: null };
      }
      return r;
    }
    this.last = { at: this.now(), body: r.data };
    return { ok: true, data: r.data };
  }

  /** The Director's settings; null when this Space has no team route (or no Director row). */
  async get(): Promise<Result<TeamView | null>> {
    const r = await this.read(true);
    return r.ok ? { ok: true, data: teamView(r.data) } : r;
  }

  /** Change the Director's permission or model; the patch is checked against the Space's own list first. */
  async set(patch: unknown): Promise<Result<TeamView>> {
    const cur = await this.read(true);
    if (!cur.ok) return cur;
    const view = teamView(cur.data);
    if (!view) return { ok: false, problem: { kind: "unsupported" } };
    const p = asTeamPatch(patch, view.options);
    if (!p) return { ok: false, problem: { kind: "error", message: "bad request" } };
    const r = await this.client.json<unknown>("PUT", "/api/team", teamBody(p));
    if (!r.ok) return r;
    this.last = { at: this.now(), body: r.data };
    const next = teamView(r.data);
    return next ? { ok: true, data: next } : { ok: false, problem: { kind: "error", message: "unexpected answer" } };
  }

  /** Each member's title in the page's language, by role (the helper cards' names). */
  async titles(lang: Lang): Promise<Record<string, string>> {
    const r = await this.read();
    const members = r.ok && r.data && typeof r.data === "object" && Array.isArray((r.data as { members?: unknown }).members) ? ((r.data as { members: Member[] }).members) : [];
    const out: Record<string, string> = {};
    for (const m of members) {
      if (typeof m?.role !== "string") continue;
      const local = m.i18n && typeof m.i18n === "object" ? (m.i18n as Record<string, { title?: unknown }>)[lang]?.title : undefined;
      const title = typeof local === "string" && local.trim() ? local.trim() : typeof m.title === "string" ? m.title : "";
      if (title) out[m.role] = title;
    }
    return out;
  }
}
