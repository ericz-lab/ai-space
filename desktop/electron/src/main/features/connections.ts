/**
 * Settings › Connections and the remote form of the first launch: the saved Spaces, checked
 * before they are saved (core's `classifyIdentity`: an ai-space this client can talk to, or one
 * behind a sign-in), made default, renamed, moved, removed, and Sign Out of one. A Space added by the
 * link of its Settings › Connect a device is ./pairing.ts's.
 */
import { classifyIdentity } from "../../core/check.ts";
import { ConnectionUrlError, normalizeConnectionUrl, origin } from "../../core/url.ts";
import type { Ctx, Feature } from "../ctx.ts";
import { isString } from "../../shared/ipc.ts";

/** The answer of `GET <space>/api/space`, without a session (nothing is saved yet). */
export async function checkSpace(url: string, fetchImpl: typeof fetch = fetch): Promise<{ ok: true; url: string; name?: string } | { ok: false; error: string; code: "url" | "unreachable" | "incompatible" | "unpaired" }> {
  let normalized: string;
  try {
    normalized = normalizeConnectionUrl(url);
  } catch (e) {
    return { ok: false, code: "url", error: e instanceof ConnectionUrlError ? `url.${e.code}` : String(e) };
  }
  const base = origin(normalized) ?? normalized;
  let status: number;
  let body: string;
  try {
    const r = await fetchImpl(`${base}/api/space`, { redirect: "manual", signal: AbortSignal.timeout(8000), headers: { Accept: "application/json" } });
    status = r.status;
    body = await r.text().catch(() => "");
  } catch (e) {
    return { ok: false, code: "unreachable", error: e instanceof Error ? e.message : String(e) };
  }
  const v = classifyIdentity(status, body);
  if ("identity" in v) return { ok: true, url: normalized, ...(v.identity.name ? { name: v.identity.name } : {}) };
  // It lets devices in by a link only (docs/remote.md#pairing): by its address alone nothing would open.
  if (v.state.kind === "unpaired") return { ok: false, code: "unpaired", error: "a link is needed" };
  // Behind an access layer's sign-in: saved, signed in on its own page afterwards.
  if (v.state.kind === "signin") return { ok: true, url: normalized };
  return { ok: false, code: "incompatible", error: v.state.kind === "incompatible" ? v.state.detail : v.state.kind };
}

export const connectionsFeature: Feature = {
  name: "connections",
  register(ctx: Ctx) {
    ctx.ipc.handle("connections.check", async (_e, url) => {
      if (!isString(url)) return { ok: false, error: "url.invalid" };
      // A saved one's own address (a new name for it) was checked when it was saved; asked without its session, a paired Space knows nobody.
      const saved = ctx.connections.all().find((c) => c.url === url);
      if (saved) return { ok: true, data: { url: saved.url } };
      const r = await checkSpace(url);
      return r.ok ? { ok: true, data: { url: r.url, ...(r.name ? { name: r.name } : {}) } } : { ok: false, error: r.code === "url" ? r.error : `${r.code}: ${r.error}` };
    });
    ctx.ipc.handle("connections.add", async (_e, input) => {
      if (!input || !isString(input.url) || !isString(input.name ?? "", 200)) return { ok: false, error: "url.invalid" };
      const first = ctx.connections.all().length === 0;
      try {
        const c = await ctx.connections.add(input.name ?? "", input.url, { makeDefault: first });
        ctx.spaces.select(c.id);
        return { ok: true, data: c };
      } catch (e) {
        return { ok: false, error: e instanceof ConnectionUrlError ? `url.${e.code}` : String(e) };
      }
    });
    ctx.ipc.handle("connections.update", async (_e, id, input) => {
      if (!isString(id, 64) || !input || !isString(input.url) || !isString(input.name ?? "", 200)) return { ok: false, error: "url.invalid" };
      try {
        const moved = await ctx.connections.update(id, input.name ?? "", input.url);
        // A new origin: what was signed in there is not this Space's any more.
        if (moved) await ctx.spaces.signOut(id);
        const c = ctx.connections.get(id);
        return c ? { ok: true, data: c } : { ok: false, error: "no such Space" };
      } catch (e) {
        return { ok: false, error: e instanceof ConnectionUrlError ? `url.${e.code}` : String(e) };
      }
    });
    ctx.ipc.handle("connections.remove", async (_e, id) => {
      const c = isString(id, 64) ? ctx.connections.get(id) : undefined;
      if (!c) return { ok: false, error: "no such Space" };
      // Its pages go first, so that none of them writes into the session it leaves empty.
      await ctx.connections.remove(c.id);
      await ctx.spaces.empty(c.id);
      return { ok: true, data: true };
    });
    ctx.ipc.handle("connections.setDefault", async (_e, id) => {
      if (!isString(id, 64)) return { ok: false, error: "no such Space" };
      await ctx.connections.setDefault(id);
      return { ok: true, data: true };
    });
    ctx.ipc.handle("space.signOut", async (_e, id) => {
      if (!isString(id, 64) || !ctx.connections.get(id)) return { ok: false, error: "no such Space" };
      await ctx.spaces.signOut(id);
      ctx.log(`signed out of a Space`);
      return { ok: true, data: true };
    });
  },
};
